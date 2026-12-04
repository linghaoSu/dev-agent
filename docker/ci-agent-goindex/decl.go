package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/tools/go/ast/astutil"
)

// §18.8.14 caps of the dependency snippets (ReviewViewHoverIndex.snippets).
const (
	maxSnippetLines      = 40
	maxSnippetBytes      = 4 << 10
	maxSnippets          = 400
	maxSnippetTotalBytes = 512 << 10
)

// hoverSnippet is ReviewViewHoverSnippet: a dependency's declaration from its
// doc comment to its end, function bodies left out, `start` the first line.
// The declaration is always kept (see fitSnippet); a long doc comment loses its top.
type hoverSnippet struct {
	Start     int      `json:"start"`
	Lines     []string `json:"lines"`
	Truncated bool     `json:"truncated,omitempty"`
	// ElidedAt is the index of the `…` standing for a function body: lines
	// from there on are no longer at Start+index in the file.
	ElidedAt int `json:"elidedAt,omitempty"`
	// CommentOmitted is how many lines of the doc comment were dropped from
	// its top so that the declaration fits (Start is past them).
	CommentOmitted int `json:"commentOmitted,omitempty"`
}

// defLocator turns an object into its def: where it is (pathRewriter), the
// declaration's whole range (§18.8.14「声明范围」) and, for a dependency or the
// standard library, a stored snippet the server could not read itself.
type defLocator struct {
	paths pathRewriter
	// fset holds the files parsed from disk (no syntax was loaded for them).
	fset   *token.FileSet
	parsed map[string]*parsedFile // disk path -> nil when unreadable
	// stdSrc is the standard library's copy under the cache root ("" until
	// made, "-" when it cannot be), see stdlibSource.
	stdSrc string
	decls  map[string]declInfo // filename:line:col:name -> range and snippet key

	snippets     map[string]*hoverSnippet
	snippetBytes int
	// The caps, fields so that tests can lower them.
	maxLines, maxBytes, maxCount, maxTotal int
}

type parsedFile struct {
	file *ast.File
	tf   *token.File
	src  []byte
}

type declInfo struct {
	startLine, endLine int
	// nameCol: the name's column (bytes) when the file was parsed from disk:
	// export data places an object at its declaration's start, so without it
	// def.Col would differ between a use in the package and one from outside.
	nameCol   int
	snippet   string
	cachePath string
}

func newDefLocator(paths pathRewriter) *defLocator {
	return &defLocator{
		paths:    paths,
		fset:     token.NewFileSet(),
		parsed:   map[string]*parsedFile{},
		decls:    map[string]declInfo{},
		snippets: map[string]*hoverSnippet{},
		maxLines: maxSnippetLines, maxBytes: maxSnippetBytes, maxCount: maxSnippets, maxTotal: maxSnippetTotalBytes,
	}
}

// locate is obj's def; syntax is the loaded file declaring it, if any. Files
// without syntax (other packages, dependencies, the standard library) are
// parsed from disk once, and only inside the checkout, the module cache or GOROOT.
func (l *defLocator) locate(fset *token.FileSet, obj types.Object, syntax *ast.File) *hoverDef {
	pos := fset.Position(obj.Pos())
	if pos.Filename == "" {
		return nil
	}
	def := l.paths.def(pos.Filename, pos.Line)
	if def == nil {
		return nil
	}
	def.Col = pos.Column
	key := fmt.Sprintf("%s:%d:%d:%s", pos.Filename, pos.Line, pos.Column, obj.Name())
	info, ok := l.decls[key]
	if !ok {
		info = l.declare(def, fset, obj, pos, syntax)
		if def.External != "" {
			info.cachePath = l.cachePath(def, pos.Filename)
		}
		l.decls[key] = info
	}
	if info.endLine > 0 {
		def.StartLine, def.EndLine = info.startLine, info.endLine
	}
	if info.nameCol > 0 {
		def.Col = info.nameCol
	}
	def.Snippet = info.snippet
	def.CachePath = info.cachePath
	return def
}

func (l *defLocator) declare(def *hoverDef, fset *token.FileSet, obj types.Object, pos token.Position, syntax *ast.File) declInfo {
	if syntax != nil {
		tf := fset.File(obj.Pos())
		path, _ := astutil.PathEnclosingInterval(syntax, obj.Pos(), obj.Pos())
		start, end, _ := declRange(path)
		if !start.IsValid() || tf == nil {
			return declInfo{}
		}
		return declInfo{startLine: tf.Line(start), endLine: tf.Line(end)}
	}
	pf := l.parse(pos.Filename)
	if pf == nil {
		return declInfo{}
	}
	id := identAt(pf, pos.Line, pos.Column, obj.Name())
	if id == nil {
		return declInfo{}
	}
	path, _ := astutil.PathEnclosingInterval(pf.file, id.Pos(), id.End())
	start, end, decl := declRange(path)
	if !start.IsValid() {
		return declInfo{}
	}
	info := declInfo{startLine: pf.tf.Line(start), endLine: pf.tf.Line(end), nameCol: pf.tf.Position(id.Pos()).Column}
	if def.External != "" {
		info.snippet = l.store(fmt.Sprintf("%s/%s:%d", def.External, def.Path, info.startLine), pf, start, end, decl)
	}
	return info
}

// parse reads and parses one file of the checkout, the module cache or GOROOT.
func (l *defLocator) parse(filename string) *parsedFile {
	disk := l.diskPath(filename)
	if disk == "" {
		return nil
	}
	if pf, ok := l.parsed[disk]; ok {
		return pf
	}
	l.parsed[disk] = nil
	src, err := os.ReadFile(disk)
	if err != nil {
		return nil
	}
	f, err := parser.ParseFile(l.fset, disk, src, parser.ParseComments|parser.SkipObjectResolution)
	if f == nil {
		return nil
	}
	_ = err // a partial file still has the declarations before the error
	pf := &parsedFile{file: f, tf: l.fset.File(f.Pos()), src: src}
	l.parsed[disk] = pf
	return pf
}

func (l *defLocator) diskPath(filename string) string {
	if rest, ok := strings.CutPrefix(filepath.ToSlash(filename), "$GOROOT/"); ok {
		if l.paths.goroot == "" {
			return ""
		}
		return filepath.Join(l.paths.goroot, filepath.FromSlash(rest))
	}
	for _, dir := range []string{l.paths.root, l.paths.modCache, l.paths.goroot} {
		if _, ok := within(dir, filename); ok {
			return filename
		}
	}
	return ""
}

// identAt is the identifier `name` on `line`, at byte column col when export
// data recorded one.
func identAt(pf *parsedFile, line, col int, name string) *ast.Ident {
	var first, exact *ast.Ident
	ast.Inspect(pf.file, func(n ast.Node) bool {
		if exact != nil {
			return false
		}
		if n == nil {
			return true
		}
		if pf.tf.Line(n.Pos()) > line || pf.tf.Line(n.End()) < line {
			return false
		}
		id, ok := n.(*ast.Ident)
		if !ok || id.Name != name || pf.tf.Line(id.Pos()) != line {
			return true
		}
		if first == nil {
			first = id
		}
		if col > 0 && pf.tf.Position(id.Pos()).Column == col {
			exact = id
		}
		return true
	})
	if exact != nil {
		return exact
	}
	return first
}

// declRange is the declaration around a declaring identifier, path as
// astutil.PathEnclosingInterval gives it (innermost first): a FuncDecl, a
// GenDecl with a single spec or else the spec, a struct/interface field or
// parameter, a short variable declaration. The doc comment is included. A
// name declared by another statement (range, label) has none.
func declRange(path []ast.Node) (start, end token.Pos, decl ast.Node) {
	for i, n := range path {
		switch n := n.(type) {
		case *ast.Field:
			return withDoc(n.Doc, n.Pos()), n.End(), n
		case *ast.TypeSpec, *ast.ValueSpec, *ast.ImportSpec:
			if i+1 < len(path) {
				if g, ok := path[i+1].(*ast.GenDecl); ok && len(g.Specs) == 1 {
					return withDoc(g.Doc, g.Pos()), g.End(), g
				}
			}
			return withDoc(specDoc(n), n.Pos()), n.End(), n
		case *ast.FuncDecl:
			return withDoc(n.Doc, n.Pos()), n.End(), n
		case *ast.AssignStmt:
			return n.Pos(), n.End(), n
		case *ast.FuncLit, *ast.BlockStmt, *ast.File:
			return token.NoPos, token.NoPos, nil
		case ast.Stmt:
			if _, ok := n.(*ast.DeclStmt); !ok {
				return token.NoPos, token.NoPos, nil
			}
		}
	}
	return token.NoPos, token.NoPos, nil
}

func specDoc(s ast.Node) *ast.CommentGroup {
	switch s := s.(type) {
	case *ast.TypeSpec:
		return s.Doc
	case *ast.ValueSpec:
		return s.Doc
	case *ast.ImportSpec:
		return s.Doc
	}
	return nil
}

func withDoc(doc *ast.CommentGroup, pos token.Pos) token.Pos {
	if doc != nil && doc.Pos() < pos {
		return doc.Pos()
	}
	return pos
}

// store records the snippet of [start, end) under key, once per declaration,
// and returns the key; "" past the per-run caps.
func (l *defLocator) store(key string, pf *parsedFile, start, end token.Pos, decl ast.Node) string {
	if _, ok := l.snippets[key]; ok {
		return key
	}
	if len(l.snippets) >= l.maxCount {
		return ""
	}
	s := l.snippet(pf, start, end, decl)
	size := 0
	for _, line := range s.Lines {
		size += len(line) + 1
	}
	if l.snippetBytes+size > l.maxTotal {
		return ""
	}
	l.snippets[key] = s
	l.snippetBytes += size
	return key
}

// snippet is the declaration's text with a function's body replaced by one
// `…` line, cut at maxLines / maxBytes.
func (l *defLocator) snippet(pf *parsedFile, start, end token.Pos, decl ast.Node) *hoverSnippet {
	tf := pf.tf
	starts := lineOffsets(pf.src)
	text := func(line int) string {
		if line < 1 || line > len(starts) {
			return ""
		}
		from, to := starts[line-1], len(pf.src)
		if line < len(starts) {
			to = starts[line] - 1
		}
		return strings.TrimSuffix(string(pf.src[from:to]), "\r")
	}
	first, last := tf.Line(start), tf.Line(end)
	var lines []string
	elidedAt := 0
	if fn, ok := decl.(*ast.FuncDecl); ok && fn.Body != nil {
		lb, rb := tf.Position(fn.Body.Lbrace), tf.Position(fn.Body.Rbrace)
		for n := first; n < lb.Line; n++ {
			lines = append(lines, text(n))
		}
		open := text(lb.Line)
		head := open[:min(lb.Column, len(open))] // through the `{`
		if lb.Line == rb.Line {
			lines = append(lines, head+" … }")
		} else {
			closing := text(rb.Line)
			indent := closing[:len(closing)-len(strings.TrimLeft(closing, " \t"))]
			elidedAt = len(lines) + 1
			lines = append(lines, head, indent+"\t…", closing[:min(rb.Column, len(closing))])
		}
	} else {
		for n := first; n <= last; n++ {
			lines = append(lines, text(n))
		}
	}
	declIndex := 0
	if decl != nil {
		declIndex = max(0, min(tf.Line(decl.Pos())-first, len(lines)))
	}
	return fitSnippet(first, lines, declIndex, elidedAt, l.maxLines, l.maxBytes)
}

// fitSnippet cuts lines (from Start = first; the declaration itself from
// lines[declIndex], the doc comment above it) to maxLines / maxBytes,
// anchored on the declaration: its lines come first, from its first line down
// (Truncated when its end does not fit), and what budget is left goes to the
// doc comment, nearest line first, so a long comment is trimmed from the top
// (CommentOmitted lines, Start moved down past them). elidedAt indexes lines.
func fitSnippet(first int, lines []string, declIndex, elidedAt, maxLines, maxBytes int) *hoverSnippet {
	s := &hoverSnippet{Lines: []string{}}
	budget := maxBytes
	var body []string
	for i, line := range lines[declIndex:] {
		if i >= maxLines || len(line)+1 > budget {
			if i == 0 {
				line = truncate(line, budget-1)
				body = append(body, line)
				budget -= len(line) + 1
			}
			s.Truncated = true
			break
		}
		body = append(body, line)
		budget -= len(line) + 1
	}
	kept := declIndex
	for kept > 0 && len(body)+declIndex-kept < maxLines && len(lines[kept-1])+1 <= budget {
		kept--
		budget -= len(lines[kept]) + 1
	}
	s.CommentOmitted = kept
	s.Start = first + kept
	s.Lines = append(append(s.Lines, lines[kept:declIndex]...), body...)
	if at := elidedAt - kept; elidedAt > 0 && at > 0 && at < len(s.Lines) {
		s.ElidedAt = at
	}
	return s
}

// cachePath is where an external def's file sits under the hover cache root,
// "/"-separated, or "" when it is not there: a module-cache file (or a
// toolchain downloaded into it) as it is, symlinks resolved; a standard
// library file from the image's GOROOT through its copy (stdlibSource).
func (l *defLocator) cachePath(def *hoverDef, filename string) string {
	root := l.paths.cacheRoot
	if root == "" {
		return ""
	}
	disk := l.diskPath(filename)
	if disk == "" {
		return ""
	}
	if realRoot, err := filepath.EvalSymlinks(root); err == nil {
		if real, err := filepath.EvalSymlinks(disk); err == nil {
			if rel, ok := within(realRoot, real); ok {
				return rel
			}
		}
	}
	if !strings.HasPrefix(def.External, "std@") {
		return ""
	}
	src := l.stdlibSource(root)
	if src == "" {
		return ""
	}
	rel, ok := within(root, filepath.Join(src, filepath.FromSlash(def.Path)))
	if !ok {
		return ""
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
		return ""
	}
	return rel
}

// stdlibSource is <root>/go/goroot/<version>/src, copied once per Go version
// from GOROOT/src: the image's GOROOT is not on the server's disk, the cache
// is. Only what a definition can be in is copied (non-test .go files, no
// testdata), into a temp dir renamed into place, so a reader never sees half
// a copy and two runs racing keep one. It is part of the Go cache unit
// (go/goroot), measured and evicted with it. "" when it cannot be made.
func (l *defLocator) stdlibSource(root string) string {
	if l.stdSrc == "-" {
		return ""
	}
	if l.stdSrc != "" {
		return l.stdSrc
	}
	l.stdSrc = "-"
	version := l.paths.goVersion
	if l.paths.goroot == "" || version == "" || strings.ContainsAny(version, `/\`) || strings.HasPrefix(version, ".") {
		return ""
	}
	dest := filepath.Join(root, "go", "goroot", version, "src")
	if _, err := os.Stat(dest); err == nil {
		l.stdSrc = dest
		return dest
	}
	if err := copyStdlib(filepath.Join(l.paths.goroot, "src"), dest); err != nil {
		return ""
	}
	l.stdSrc = dest
	return dest
}

func copyStdlib(from, dest string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	temp, err := os.MkdirTemp(filepath.Dir(dest), "src.tmp-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temp)
	err = filepath.WalkDir(from, func(file string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if entry.Name() == "testdata" {
				return filepath.SkipDir
			}
			return nil
		}
		name := entry.Name()
		if !entry.Type().IsRegular() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(from, file)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		out := filepath.Join(temp, rel)
		if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
			return err
		}
		return os.WriteFile(out, data, 0o644)
	})
	if err != nil {
		return err
	}
	if err := os.Rename(temp, dest); err != nil {
		// Another run finished the same copy first: keep theirs.
		if _, statErr := os.Stat(dest); statErr == nil {
			return nil
		}
		return err
	}
	return nil
}
