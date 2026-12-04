package main

import (
	"fmt"
	"go/ast"
	"go/format"
	"go/token"
	"go/types"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	maxHoverBytes = 1000
	maxDocBytes   = 300
)

// hoverDef is ReviewViewHoverDef: a repo path, or for `external` the path
// inside a module ("github.com/x/y@v1.2.3") or the standard library ("std@go1.27.1").
// Line is the name's line; StartLine–EndLine the whole declaration, doc
// comment included (§18.8.14), and Snippet the key of an external one's
// stored source in headResult.Snippets.
type hoverDef struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	// Col is the name's column as go/token reports it (bytes, 1-based): with
	// Path and Line it keys the definition's references (§18.8.18).
	Col       int    `json:"col,omitempty"`
	External  string `json:"external,omitempty"`
	StartLine int    `json:"startLine,omitempty"`
	EndLine   int    `json:"endLine,omitempty"`
	Snippet   string `json:"snippet,omitempty"`
	// CachePath is, for External, the file's path under the hover cache root
	// (go/mod/…, or go/goroot/<version>/src/… for the standard library), from
	// which the server reads the whole file for the peek (§18.8.14).
	CachePath string `json:"cachePath,omitempty"`
}

// hoverToken is ReviewViewHoverToken; col and len are in UTF-16 code units, col 1-based.
type hoverToken struct {
	Line  int       `json:"line"`
	Col   int       `json:"col"`
	Len   int       `json:"len"`
	Hover string    `json:"hover"`
	Doc   string    `json:"doc,omitempty"`
	Def   *hoverDef `json:"def,omitempty"`
}

// fileTokens walks one file and returns the hover tokens on `lines`.
type tokenContext struct {
	fset  *token.FileSet
	pkg   *types.Package
	info  *types.Info
	docs  map[token.Pos]string
	lines map[int]bool
	// all: every line (§18.8.17 a `full` file); `lines` is then not consulted.
	all bool
	// src is the file's content, for UTF-16 columns.
	src []byte
	// locate maps a declared object to its def (repo-relative or external); nil skips defs.
	locate func(fset *token.FileSet, obj types.Object) *hoverDef
	// added: the file's added lines; offer (§18.8.18, nil: no references pass) queues a token's
	// definition with its priority (1 declared on an added line, 2 used there, 3 a context line).
	added map[int]bool
	offer func(fset *token.FileSet, obj types.Object, def *hoverDef, priority int)
}

func fileTokens(f *ast.File, c tokenContext) []hoverToken {
	local := importNames(f, c.pkg)
	lineStarts := lineOffsets(c.src)
	var out []hoverToken
	ast.Inspect(f, func(n ast.Node) bool {
		id, ok := n.(*ast.Ident)
		if !ok || id.Name == "_" {
			return true
		}
		pos := c.fset.Position(id.Pos())
		if !c.all && !c.lines[pos.Line] {
			return true
		}
		obj := c.info.Uses[id]
		if obj == nil {
			obj = c.info.Defs[id]
		}
		if obj == nil {
			return true
		}
		t := hoverToken{
			Line: pos.Line,
			Col:  utf16Column(c.src, lineStarts, pos.Line, pos.Column),
			Len:  utf16Len(id.Name),
		}
		t.Hover = hoverString(obj, c.pkg, local)
		if inst, ok := c.info.Instances[id]; ok {
			if fn, ok := obj.(*types.Func); ok {
				// gopls shows the instantiated signature of a generic call.
				t.Hover = "func " + qualifiedName(fn, c.pkg, local) + strings.TrimPrefix(types.TypeString(inst.Type, qualifier(c.pkg, local)), "func")
			}
		}
		t.Hover = truncate(t.Hover, maxHoverBytes)
		t.Doc = firstSentence(c.docs[obj.Pos()])
		if c.locate != nil && obj.Pos().IsValid() {
			t.Def = c.locate(c.fset, obj)
		}
		if c.offer != nil && t.Def != nil {
			// 3 a line the diff shows, 4 (§18.8.17) an unchanged line of a whole-file pass.
			priority := 3
			if !c.lines[pos.Line] {
				priority = 4
			}
			if c.added[pos.Line] {
				priority = 2
				if c.info.Defs[id] == obj {
					priority = 1
				}
			}
			c.offer(c.fset, obj, t.Def, priority)
		}
		out = append(out, t)
		return true
	})
	return out
}

// importNames maps import paths to the name this file uses for them, the way
// gopls qualifies types (`corev1.Pod`, not `v1.Pod`).
func importNames(f *ast.File, here *types.Package) map[string]string {
	local := map[string]string{}
	for _, im := range f.Imports {
		path := strings.Trim(im.Path.Value, "\"`")
		switch {
		case im.Name != nil && im.Name.Name != "_" && im.Name.Name != ".":
			local[path] = im.Name.Name
		case here != nil:
			for _, ip := range here.Imports() {
				if ip.Path() == path {
					local[path] = ip.Name()
				}
			}
		}
	}
	return local
}

// hoverString approximates gopls' hover signature: qualified by the file's
// import names, constants with their value, packages with their path.
func hoverString(obj types.Object, here *types.Package, local map[string]string) string {
	q := qualifier(here, local)
	switch o := obj.(type) {
	case *types.PkgName:
		return "package " + o.Imported().Name() + " (\"" + o.Imported().Path() + "\")"
	case *types.Const:
		s := types.ObjectString(obj, q)
		if v := o.Val().ExactString(); len(v) <= 100 {
			s += " = " + v
		}
		return s
	case *types.TypeName:
		if decl, ok := typeDecl(o, q, maxHoverBytes); ok {
			return decl
		}
	}
	return types.ObjectString(obj, q)
}

// typeDecl prints a defined struct or interface type the way gopls' hover
// does (`typeDeclContent`, which gofmt-formats the declaration): one member
// per line, columns aligned, struct tags as raw strings. go/types' one-line
// `struct{a int "tag"; …}` is unreadable for a protobuf message, and is the
// shape that makes the web view's Go grammar backtrack.
//
// gopls prints from the syntax and keeps every field, unexported ones
// included (its TODO to omit inaccessible fields is not done), and has no
// limit. Here the type often comes from export data (no syntax), so members
// are printed from go/types, without comments; a declaration over max bytes
// keeps the members that fit and says how many it left out.
func typeDecl(obj *types.TypeName, q types.Qualifier, max int) (string, bool) {
	if obj.IsAlias() {
		return "", false
	}
	var members []string
	switch u := obj.Type().Underlying().(type) {
	case *types.Struct:
		for i := 0; i < u.NumFields(); i++ {
			f := u.Field(i)
			line := types.TypeString(f.Type(), q)
			if !f.Embedded() {
				line = f.Name() + " " + line
			}
			if tag := u.Tag(i); tag != "" {
				line += " " + tagLiteral(tag)
			}
			members = append(members, line)
		}
	case *types.Interface:
		for i := 0; i < u.NumEmbeddeds(); i++ {
			members = append(members, types.TypeString(u.EmbeddedType(i), q))
		}
		for i := 0; i < u.NumExplicitMethods(); i++ {
			m := u.ExplicitMethod(i)
			members = append(members, m.Name()+strings.TrimPrefix(types.TypeString(m.Type(), q), "func"))
		}
	default:
		return "", false
	}
	if len(members) == 0 {
		return "", false // `type T struct{}` stays on one line, as gofmt keeps it
	}
	// "type Name[T any] " — ObjectString's text before the underlying type.
	full := types.ObjectString(obj, q)
	under := types.TypeString(obj.Type().Underlying(), q)
	if !strings.HasSuffix(full, under) {
		return "", false
	}
	head := full[:len(full)-len(under)] + strings.SplitN(under, "{", 2)[0] + " {\n"
	for kept := len(members); kept > 0; kept-- {
		body := "\t" + strings.Join(members[:kept], "\n\t") + "\n"
		if kept < len(members) {
			body += fmt.Sprintf("\t// … 还有 %d 项未显示\n", len(members)-kept)
		}
		text := gofmt(head + body + "}")
		if len(text) <= max {
			return text, true
		}
	}
	return "", false
}

// tagLiteral is a struct tag as gofmt would show the source: a raw string
// unless the tag itself holds a backquote (or is not printable on one line).
func tagLiteral(tag string) string {
	if !strings.ContainsAny(tag, "`\r\n") && strconv.CanBackquote(tag) {
		return "`" + tag + "`"
	}
	return strconv.Quote(tag)
}

// gofmt aligns the members' columns like gopls' format.Node; text it cannot
// parse is returned unaligned.
func gofmt(text string) string {
	out, err := format.Source([]byte(text))
	if err != nil {
		return text
	}
	return strings.TrimSuffix(string(out), "\n")
}

func qualifier(here *types.Package, local map[string]string) types.Qualifier {
	return func(p *types.Package) string {
		if p == nil || (here != nil && p.Path() == here.Path()) {
			return ""
		}
		if n, ok := local[p.Path()]; ok {
			return n
		}
		return p.Name()
	}
}

func qualifiedName(obj types.Object, here *types.Package, local map[string]string) string {
	if q := qualifier(here, local)(obj.Pkg()); q != "" {
		return q + "." + obj.Name()
	}
	return obj.Name()
}

// collectDocs records the doc comment of every declared name of f by its position.
func collectDocs(f *ast.File, docs map[token.Pos]string) {
	for _, d := range f.Decls {
		switch d := d.(type) {
		case *ast.FuncDecl:
			if d.Doc != nil {
				docs[d.Name.Pos()] = d.Doc.Text()
			}
		case *ast.GenDecl:
			for _, s := range d.Specs {
				var doc *ast.CommentGroup
				var names []*ast.Ident
				switch s := s.(type) {
				case *ast.TypeSpec:
					doc, names = s.Doc, []*ast.Ident{s.Name}
					collectFieldDocs(s.Type, docs)
				case *ast.ValueSpec:
					doc, names = s.Doc, s.Names
				}
				if doc == nil && len(d.Specs) == 1 {
					doc = d.Doc
				}
				if doc != nil {
					for _, n := range names {
						docs[n.Pos()] = doc.Text()
					}
				}
			}
		}
	}
}

func collectFieldDocs(t ast.Expr, docs map[token.Pos]string) {
	var fields *ast.FieldList
	switch t := t.(type) {
	case *ast.StructType:
		fields = t.Fields
	case *ast.InterfaceType:
		fields = t.Methods
	}
	if fields == nil {
		return
	}
	for _, field := range fields.List {
		doc := field.Doc
		if doc == nil {
			doc = field.Comment
		}
		if doc == nil {
			continue
		}
		for _, n := range field.Names {
			docs[n.Pos()] = doc.Text()
		}
	}
}

// firstSentence is a doc comment's first sentence on one line, at most maxDocBytes.
func firstSentence(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if i := strings.Index(s, ". "); i >= 0 {
		s = s[:i+1]
	}
	return truncate(s, maxDocBytes)
}

// truncate cuts s to at most n bytes without splitting a rune.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func lineOffsets(src []byte) []int {
	starts := []int{0}
	for i, b := range src {
		if b == '\n' {
			starts = append(starts, i+1)
		}
	}
	return starts
}

// utf16Column turns go/token's 1-based byte column into the 1-based UTF-16
// column the page uses (ReviewViewHoverToken.col).
func utf16Column(src []byte, starts []int, line, byteCol int) int {
	if line < 1 || line > len(starts) || byteCol < 1 {
		return byteCol
	}
	start := starts[line-1]
	end := start + byteCol - 1
	if end > len(src) {
		return byteCol
	}
	return utf16Len(string(src[start:end])) + 1
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		n += len(utf16.Encode([]rune{r}))
	}
	return n
}
