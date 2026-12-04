package main

// §18.8.18 references (docs/design/review-view-design.md): who uses each
// definition the head's tokens reach. One sweep answers every definition at
// once: the touched packages are loaded already (with TypesInfo); the
// module's other packages that import a definition's package directly are
// loaded too (nearest first, at most MaxPackages, while the budget lasts),
// and every package's `TypesInfo.Uses` is matched against the definitions by
// declaration position — separate loads give separate types.Object values
// for one declaration, so identity would not do.

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"golang.org/x/tools/go/packages"
)

const (
	defaultReferencesBudgetMs     = 30_000
	defaultMaxReferenceSymbols    = 400
	defaultMaxReferencesPerSymbol = 100
	defaultMaxReferencePackages   = 200
	maxReferenceText              = 160
	referencePackagesPerLoad      = 25
)

// referencesRequest is extractRequest.References.
type referencesRequest struct {
	BudgetMs     int      `json:"budgetMs,omitempty"`
	MaxSymbols   int      `json:"maxSymbols,omitempty"`
	MaxPerSymbol int      `json:"maxPerSymbol,omitempty"`
	MaxPackages  int      `json:"maxPackages,omitempty"`
	Skip         []string `json:"skip,omitempty"`
}

// reference is ReviewViewHoverReference.
type reference struct {
	Path    string `json:"path"`
	Line    int    `json:"line"`
	Col     int    `json:"col"`
	Len     int    `json:"len"`
	Text    string `json:"text,omitempty"`
	TextCol *int   `json:"textCol,omitempty"`
	Write   bool   `json:"write,omitempty"`
	In      string `json:"in,omitempty"`
}

// referenceSet is ReviewViewHoverReferenceSet.
type referenceSet struct {
	Total   int         `json:"total"`
	Refs    []reference `json:"refs"`
	Partial string      `json:"partial,omitempty"`
}

// referenceKey is the TS extractor's referenceKeyOf: `[external|]path:line[:col]`.
func referenceKey(def *hoverDef) string {
	at := fmt.Sprintf("%s:%d", def.Path, def.Line)
	if def.Col > 0 {
		at += fmt.Sprintf(":%d", def.Col)
	}
	if def.External != "" {
		return def.External + "|" + at
	}
	return at
}

// wantedDef is one definition to look up: its declaration position (file:line:col
// as go/types reports it), its package, and its priority (1 a declaration on an
// added line, 2 a use on an added line, 3 a context line).
type wantedDef struct {
	key      string
	def      *hoverDef
	pkgPath  string
	priority int
	order    int
	// local: declared inside a function, so every use is in its own (loaded) file.
	local bool
}

// referenceQueue collects the definitions, keeping each one's best priority.
type referenceQueue struct {
	byPos map[string]*wantedDef
	n     int
}

func newReferenceQueue() *referenceQueue { return &referenceQueue{byPos: map[string]*wantedDef{}} }

// declPos keys a declaration across loads: the real file path, the line and
// the name. Not the column — export data places an object at its declaration's
// start (`func`), source at its name — nor the raw path (/var vs /private/var).
func declPos(fset *token.FileSet, obj types.Object) string {
	p := fset.Position(obj.Pos())
	return fmt.Sprintf("%s:%d:%s", realPath(p.Filename), p.Line, obj.Name())
}

var realPaths = map[string]string{}

func realPath(file string) string {
	if real, ok := realPaths[file]; ok {
		return real
	}
	real := file
	if resolved, err := filepath.EvalSymlinks(file); err == nil {
		real = resolved
	}
	realPaths[file] = real
	return real
}

func (q *referenceQueue) offer(fset *token.FileSet, obj types.Object, def *hoverDef, priority int) {
	if def == nil || def.Path == "" || def.Line == 0 || !obj.Pos().IsValid() {
		return
	}
	if _, ok := obj.(*types.PkgName); ok {
		return // an import name: its uses are the package's, not worth a list
	}
	pos := declPos(fset, obj)
	if known, ok := q.byPos[pos]; ok {
		if priority < known.priority {
			known.priority = priority
		}
		return
	}
	pkgPath := ""
	if obj.Pkg() != nil {
		pkgPath = obj.Pkg().Path()
	}
	local := obj.Pkg() != nil && obj.Parent() != nil && obj.Parent() != obj.Pkg().Scope() && obj.Parent() != types.Universe
	q.byPos[pos] = &wantedDef{key: referenceKey(def), def: def, pkgPath: pkgPath, priority: priority, order: q.n, local: local}
	q.n++
}

func (q *referenceQueue) sorted() []*wantedDef {
	out := make([]*wantedDef, 0, len(q.byPos))
	for _, w := range q.byPos {
		out = append(out, w)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.priority != b.priority {
			return a.priority < b.priority
		}
		if (a.def.External != "") != (b.def.External != "") {
			return a.def.External == ""
		}
		return a.order < b.order
	})
	return out
}

// referencesOutcome is what the pass adds to the head result.
type referencesOutcome struct {
	references map[string]*referenceSet
	skipped    map[string]string
	scope      []string
}

// loadedModule is one module's touched packages as loadSide loaded them.
type loadedModule struct {
	dir  string
	pkgs []*packages.Package
}

// findReferences runs the pass over the modules loadSide loaded. changed maps a
// head path to its added lines (places there sort first).
func findReferences(root string, modules []loadedModule, queue *referenceQueue, req referencesRequest, changed map[string]map[int]bool) referencesOutcome {
	out := referencesOutcome{references: map[string]*referenceSet{}, skipped: map[string]string{}}
	budget := time.Duration(req.BudgetMs) * time.Millisecond
	if budget <= 0 {
		budget = defaultReferencesBudgetMs * time.Millisecond
	}
	deadline := time.Now().Add(budget)
	maxSymbols := req.MaxSymbols
	if maxSymbols <= 0 {
		maxSymbols = defaultMaxReferenceSymbols
	}
	maxPer := req.MaxPerSymbol
	if maxPer <= 0 {
		maxPer = defaultMaxReferencesPerSymbol
	}
	maxPackages := req.MaxPackages
	if maxPackages <= 0 {
		maxPackages = defaultMaxReferencePackages
	}
	skip := map[string]bool{}
	for _, k := range req.Skip {
		skip[k] = true
	}

	// The definitions to answer, by declaration position.
	selected := map[*wantedDef]bool{}
	wantedPkgs := map[string]bool{}
	n := 0
	for _, w := range queue.sorted() {
		if skip[w.key] {
			continue
		}
		if n >= maxSymbols {
			out.skipped[w.key] = "budget"
			continue
		}
		n++
		selected[w] = true
		if w.pkgPath != "" && !w.local {
			wantedPkgs[w.pkgPath] = true
		}
	}
	wanted := map[string]*wantedDef{}
	for pos, w := range queue.byPos {
		if selected[w] {
			wanted[pos] = w
		}
	}
	if len(wanted) == 0 {
		return out
	}

	found := map[string]map[string]reference{} // key -> position -> reference
	sources := map[string][]byte{}
	scanned := map[string]bool{} // package ID
	scan := func(p *packages.Package) {
		if p.TypesInfo == nil || scanned[p.ID] {
			return
		}
		scanned[p.ID] = true
		for i, f := range p.Syntax {
			if i >= len(p.CompiledGoFiles) {
				break
			}
			scanFile(root, p, f, p.CompiledGoFiles[i], wanted, found, sources)
		}
	}

	searched, total := 0, 0
	partial := ""
	for _, m := range modules {
		have := map[string]bool{}
		for _, p := range m.pkgs {
			packages.Visit([]*packages.Package{p}, nil, func(q *packages.Package) {
				// Only the module's own packages: dependencies have no syntax here.
				// A package loaded only as a dependency has no syntax or uses: it is not searched yet (copilot !249).
				if q.Module != nil && q.Module.Dir == m.dir && q.TypesInfo != nil && len(q.Syntax) > 0 {
					have[q.PkgPath] = true
					scan(q)
				}
			})
		}
		// The module's other packages that import a wanted package directly.
		listed, err := listImporters(m.dir, wantedPkgs, have)
		total += len(have) + len(listed)
		searched += len(have)
		if err != nil {
			partial = "Go 包列表读取失败，只搜索了改动涉及的包"
			continue
		}
		sort.SliceStable(listed, func(i, j int) bool { return dirDepth(m.dir, listed[i]) < dirDepth(m.dir, listed[j]) })
		for start := 0; start < len(listed); start += referencePackagesPerLoad {
			if time.Now().After(deadline) || searched >= maxPackages {
				break
			}
			end := start + referencePackagesPerLoad
			if end > len(listed) {
				end = len(listed)
			}
			if left := maxPackages - searched; end-start > left {
				end = start + left
			}
			patterns := make([]string, 0, end-start)
			for _, l := range listed[start:end] {
				patterns = append(patterns, l.ImportPath)
			}
			mode := packages.NeedName | packages.NeedFiles | packages.NeedCompiledGoFiles | packages.NeedSyntax |
				packages.NeedTypes | packages.NeedTypesInfo | packages.NeedModule
			pkgs, err := packages.Load(&packages.Config{Mode: mode, Dir: m.dir, Tests: true}, patterns...)
			searched += end - start
			if err != nil {
				continue
			}
			for _, p := range pkgs {
				scan(p)
			}
		}
	}
	if searched < total {
		partial = fmt.Sprintf("只搜索了 %d / %d 个包", searched, total)
	}
	if total > 0 {
		out.scope = []string{fmt.Sprintf("%d 个 Go 包", searched)}
	}

	for pos, w := range wanted {
		refs := make([]reference, 0, len(found[pos]))
		for _, r := range found[pos] {
			refs = append(refs, r)
		}
		isChanged := func(r reference) bool { return changed[r.Path][r.Line] }
		sort.Slice(refs, func(i, j int) bool {
			a, b := refs[i], refs[j]
			if isChanged(a) != isChanged(b) {
				return isChanged(a)
			}
			if a.Path != b.Path {
				return a.Path < b.Path
			}
			if a.Line != b.Line {
				return a.Line < b.Line
			}
			return a.Col < b.Col
		})
		set := &referenceSet{Total: len(refs), Refs: refs}
		if len(refs) > maxPer {
			set.Refs = refs[:maxPer]
		}
		// Package-scoped definitions may have uses in packages left unsearched; locals cannot.
		if partial != "" && !w.local {
			set.Partial = partial
		}
		if existing, ok := out.references[w.key]; ok && existing.Total >= set.Total {
			continue
		}
		out.references[w.key] = set
	}
	return out
}

// scanFile records every use of a wanted definition in one file.
func scanFile(root string, p *packages.Package, f *ast.File, abs string, wanted map[string]*wantedDef, found map[string]map[string]reference, sources map[string][]byte) {
	rel, ok := within(root, abs)
	if !ok {
		return
	}
	writes := writePositions(f)
	var funcs []*ast.FuncDecl
	for _, d := range f.Decls {
		if fd, ok := d.(*ast.FuncDecl); ok {
			funcs = append(funcs, fd)
		}
	}
	for id, obj := range p.TypesInfo.Uses {
		if obj == nil || !obj.Pos().IsValid() || p.Fset.File(id.Pos()) != p.Fset.File(f.Pos()) {
			continue
		}
		pos := declPos(p.Fset, obj)
		if _, ok := wanted[pos]; !ok {
			continue
		}
		at := p.Fset.Position(id.Pos())
		src, ok := sources[abs]
		if !ok {
			src, _ = os.ReadFile(abs)
			sources[abs] = src
		}
		starts := lineOffsets(src)
		r := reference{Path: rel, Line: at.Line, Col: utf16Column(src, starts, at.Line, at.Column), Len: utf16Len(id.Name), Write: writes[id.Pos()]}
		if at.Line >= 1 && at.Line <= len(starts) {
			lineEnd := len(src)
			if at.Line < len(starts) {
				lineEnd = starts[at.Line] - 1
			}
			raw := strings.TrimRight(string(src[starts[at.Line-1]:lineEnd]), "\r")
			trimmed := strings.TrimLeft(raw, " \t")
			if trimmed != "" {
				cut := utf16Len(raw[:len(raw)-len(trimmed)])
				col := r.Col - 1 - cut
				text := []rune(trimmed)
				if len(text) > maxReferenceText {
					text = text[:maxReferenceText]
				}
				r.Text = string(text)
				if col >= 0 && col < maxReferenceText {
					r.TextCol = &col
				}
			}
		}
		for _, fd := range funcs {
			if fd.Pos() <= id.Pos() && id.Pos() < fd.End() {
				r.In = funcName(fd)
				break
			}
		}
		key := fmt.Sprintf("%s:%d:%d", rel, r.Line, r.Col)
		if found[pos] == nil {
			found[pos] = map[string]reference{}
		}
		found[pos][key] = r
	}
}

// writePositions: identifiers assigned to (`x = …`, `x.f += …`, not `:=`) or
// incremented / decremented.
func writePositions(f *ast.File) map[token.Pos]bool {
	out := map[token.Pos]bool{}
	mark := func(e ast.Expr) {
		for {
			switch x := e.(type) {
			case *ast.ParenExpr:
				e = x.X
				continue
			case *ast.Ident:
				out[x.Pos()] = true
			case *ast.SelectorExpr:
				out[x.Sel.Pos()] = true
			case *ast.StarExpr:
				e = x.X
				continue
			}
			return
		}
	}
	ast.Inspect(f, func(n ast.Node) bool {
		switch s := n.(type) {
		case *ast.AssignStmt:
			if s.Tok != token.DEFINE {
				for _, lhs := range s.Lhs {
					mark(lhs)
				}
			}
		case *ast.IncDecStmt:
			mark(s.X)
		}
		return true
	})
	return out
}

func funcName(fd *ast.FuncDecl) string {
	if fd.Recv != nil && len(fd.Recv.List) > 0 {
		t := fd.Recv.List[0].Type
		for {
			switch x := t.(type) {
			case *ast.StarExpr:
				t = x.X
				continue
			case *ast.IndexExpr:
				t = x.X
				continue
			case *ast.IndexListExpr:
				t = x.X
				continue
			}
			break
		}
		if id, ok := t.(*ast.Ident); ok {
			return id.Name + "." + fd.Name.Name
		}
	}
	return fd.Name.Name
}

// listedPackage is the part of `go list -json` the pass reads.
type listedPackage struct {
	ImportPath   string
	Dir          string
	Imports      []string
	TestImports  []string
	XTestImports []string
}

// listImporters lists the module's packages not searched yet that are a wanted package or import one directly.
func listImporters(dir string, wanted, have map[string]bool) ([]listedPackage, error) {
	raw, err := goCommand(dir, nil, 2*time.Minute, "list", "-e", "-json=ImportPath,Dir,Imports,TestImports,XTestImports", "./...")
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	var out []listedPackage
	for dec.More() {
		var p listedPackage
		if err := dec.Decode(&p); err != nil {
			return nil, err
		}
		if have[p.ImportPath] {
			continue
		}
		// The definition's own package (and its tests) uses it too.
		hit := wanted[p.ImportPath]
		for _, list := range [][]string{p.Imports, p.TestImports, p.XTestImports} {
			for _, im := range list {
				if wanted[im] {
					hit = true
				}
			}
		}
		if hit {
			out = append(out, p)
		}
	}
	return out, nil
}

// dirDepth: how deep a listed package sits under the module (shallower first: they tend to be the main users).
func dirDepth(module string, p listedPackage) int {
	rel, _ := filepath.Rel(module, p.Dir)
	return strings.Count(filepath.ToSlash(rel), "/")
}
