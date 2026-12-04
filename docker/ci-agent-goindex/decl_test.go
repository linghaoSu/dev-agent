package main

import (
	"fmt"
	"go/ast"
	"go/build"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// depImporter type-checks "example.com/dep" from a fake module cache and
// everything else from GOROOT's source, all into one FileSet.
type depImporter struct {
	fset   *token.FileSet
	depDir string
	std    types.Importer
	dep    *types.Package
}

func (d *depImporter) Import(path string) (*types.Package, error) {
	if path != "example.com/dep" {
		return d.std.Import(path)
	}
	if d.dep != nil {
		return d.dep, nil
	}
	entries, err := os.ReadDir(d.depDir)
	if err != nil {
		return nil, err
	}
	var files []*ast.File
	for _, e := range entries {
		f, err := parser.ParseFile(d.fset, filepath.Join(d.depDir, e.Name()), nil, 0)
		if err != nil {
			return nil, err
		}
		files = append(files, f)
	}
	conf := types.Config{Importer: d.std}
	pkg, err := conf.Check(path, d.fset, files, nil)
	d.dep = pkg
	return pkg, err
}

// locateAll type-checks the repo file src (written to <root>/p/p.go) against
// dep, a module "example.com/dep@v1.0.0" in a fake module cache, and returns
// its hover tokens with defs from a real defLocator.
func locateAll(t *testing.T, src, dep string, tune func(*defLocator)) ([]hoverToken, *defLocator) {
	t.Helper()
	dir := t.TempDir()
	root, modCache := filepath.Join(dir, "repo"), filepath.Join(dir, "mod")
	depDir := filepath.Join(modCache, "example.com", "dep@v1.0.0")
	writeTree(t, root, map[string]string{"p/p.go": src})
	writeTree(t, depDir, map[string]string{"dep.go": dep})
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, filepath.Join(root, "p", "p.go"), nil, parser.ParseComments)
	if err != nil {
		t.Fatal(err)
	}
	info := &types.Info{
		Defs:      map[*ast.Ident]types.Object{},
		Uses:      map[*ast.Ident]types.Object{},
		Instances: map[*ast.Ident]types.Instance{},
	}
	imp := &depImporter{fset: fset, depDir: depDir, std: importer.ForCompiler(fset, "source", nil)}
	pkg, err := (&types.Config{Importer: imp}).Check("example.com/p", fset, []*ast.File{f}, info)
	if err != nil {
		t.Fatal(err)
	}
	loc := newDefLocator(pathRewriter{root: root, modCache: modCache, goroot: build.Default.GOROOT, goVersion: "go1.99"})
	if tune != nil {
		tune(loc)
	}
	syntax := map[*token.File]*ast.File{fset.File(f.Pos()): f}
	lines := map[int]bool{}
	for i := 1; i <= strings.Count(src, "\n")+1; i++ {
		lines[i] = true
	}
	tokens := fileTokens(f, tokenContext{fset: fset, pkg: pkg, info: info, docs: map[token.Pos]string{}, lines: lines, src: []byte(src),
		locate: func(fs *token.FileSet, obj types.Object) *hoverDef {
			return loc.locate(fs, obj, syntax[fs.File(obj.Pos())])
		}})
	return tokens, loc
}

func defOf(t *testing.T, tokens []hoverToken, src, name string, n int) hoverDef {
	t.Helper()
	tok := hoverAt(t, tokens, src, name, n)
	if tok.Def == nil {
		t.Fatalf("%s #%d has no def", name, n)
	}
	return *tok.Def
}

func wantRange(t *testing.T, what string, d hoverDef, line, start, end int) {
	t.Helper()
	if d.Line != line || d.StartLine != start || d.EndLine != end {
		t.Errorf("%s: def line %d range %d–%d, want %d range %d–%d (%+v)", what, d.Line, d.StartLine, d.EndLine, line, start, end, d)
	}
}

const repoSrc = `package p

import "example.com/dep"

// Hello greets.
// Twice.
func Hello() string {
	return "hi"
}

// Limits of the page.
const (
	// Min is the floor.
	Min = 1
	Max = 10
)

// Single is alone.
const Single = 2

type T struct {
	// N counts.
	N int
	M, K string
}

// Inc adds.
func (t *T) Inc(by int) {
	t.N += by
}

func use() {
	local := Hello()
	for i := range 3 {
		_ = i
	}
	var t T
	t.Inc(Min + Max + Single)
	_ = t.M
	_ = local
	_ = dep.Do(1)
	_ = dep.Do(2)
	var w dep.Wide
	_ = w
	_ = dep.One()
}
`

var depSrc = `package dep

// Do does it.
//
// At length.
func Do(n int) int {
	if n > 0 {
		return n
	}
	return 0
}

// One is short.
func One() int { return 1 }

// Wide is long.
type Wide struct {
` + wideFields + `}
`

var wideFields = func() string {
	var b strings.Builder
	for i := 0; i < 50; i++ {
		fmt.Fprintf(&b, "\tF%02d int\n", i)
	}
	return b.String()
}()

func TestDeclRangesInTheRepo(t *testing.T) {
	tokens, _ := locateAll(t, repoSrc, depSrc, nil)
	wantRange(t, "func with doc", defOf(t, tokens, repoSrc, "Hello", 1), 7, 5, 9)
	wantRange(t, "grouped const spec with its doc", defOf(t, tokens, repoSrc, "Min", 1), 14, 13, 14)
	wantRange(t, "grouped const spec", defOf(t, tokens, repoSrc, "Max", 1), 15, 15, 15)
	wantRange(t, "single const: the GenDecl", defOf(t, tokens, repoSrc, "Single", 1), 19, 18, 19)
	wantRange(t, "struct field with doc", defOf(t, tokens, repoSrc, "N", 1), 23, 22, 23)
	wantRange(t, "field of a multi-name field", defOf(t, tokens, repoSrc, "M", 1), 24, 24, 24)
	wantRange(t, "method", defOf(t, tokens, repoSrc, "Inc", 1), 28, 27, 30)
	wantRange(t, "short variable declaration", defOf(t, tokens, repoSrc, "local", 1), 33, 33, 33)
	if d := defOf(t, tokens, repoSrc, "i", 1); d.StartLine != 0 || d.EndLine != 0 {
		t.Errorf("range variable: %+v, want no range", d)
	}
	if d := defOf(t, tokens, repoSrc, "Hello", 1); d.Snippet != "" || d.External != "" {
		t.Errorf("repo def has a snippet: %+v", d)
	}
}

func TestExternalSnippets(t *testing.T) {
	tokens, loc := locateAll(t, repoSrc, depSrc, nil)
	do := defOf(t, tokens, repoSrc, "Do", 0)
	if do.External != "example.com/dep@v1.0.0" || do.Path != "dep.go" {
		t.Fatalf("Do def = %+v", do)
	}
	wantRange(t, "external func", do, 6, 3, 11)
	if do.Snippet != "example.com/dep@v1.0.0/dep.go:3" {
		t.Fatalf("snippet key = %q", do.Snippet)
	}
	got := loc.snippets[do.Snippet]
	want := []string{"// Do does it.", "//", "// At length.", "func Do(n int) int {", "\t…", "}"}
	if got == nil || got.Start != 3 || got.Truncated || strings.Join(got.Lines, "\n") != strings.Join(want, "\n") {
		t.Fatalf("Do snippet = %+v, want body elided: %q", got, want)
	}
	if got.ElidedAt != 4 {
		t.Fatalf("Do snippet elidedAt = %d, want 4 (the `…` line)", got.ElidedAt)
	}
	// The second use shares the one stored snippet.
	if again := defOf(t, tokens, repoSrc, "Do", 1); again.Snippet != do.Snippet {
		t.Errorf("second use snippet = %q", again.Snippet)
	}

	one := defOf(t, tokens, repoSrc, "One", 0)
	if s := loc.snippets[one.Snippet]; s == nil || strings.Join(s.Lines, "\n") != "// One is short.\nfunc One() int { … }" {
		t.Errorf("one-line func snippet = %+v", s)
	}

	wide := defOf(t, tokens, repoSrc, "Wide", 0)
	wantRange(t, "external struct", wide, 17, 16, 68)
	s := loc.snippets[wide.Snippet]
	// A body past the cap: the declaration from its first line, cut below; the
	// doc comment above it gives way (the declaration is anchored, see fitSnippet).
	if s == nil || !s.Truncated || len(s.Lines) != maxSnippetLines || s.Start != 17 || s.Lines[0] != "type Wide struct {" || s.CommentOmitted != 1 {
		t.Errorf("wide snippet = %+v, want the struct from line 17, truncated at %d lines, comment omitted", s, maxSnippetLines)
	}

	// Dedupe: one snippet per declaration, plus whatever the standard library added (none here).
	if len(loc.snippets) != 3 {
		t.Errorf("snippets = %d, want 3: %v", len(loc.snippets), keys(loc.snippets))
	}
}

// The peek on `ctx.Value(…)` once showed only lines of the long doc comment
// above context.Context.Value: the window ran 40 lines down from the
// comment's top and never reached the method.
func TestSnippetKeepsDeclarationUnderLongDoc(t *testing.T) {
	src := "package p\n\nimport \"context\"\n\nfunc get(ctx context.Context) any {\n\treturn ctx.Value(1)\n}\n"
	tokens, loc := locateAll(t, src, "package dep\n", nil)
	d := defOf(t, tokens, src, "Value", 0)
	if !strings.HasPrefix(d.External, "std@") || d.Path != "context/context.go" {
		t.Fatalf("Value def = %+v", d)
	}
	s := loc.snippets[d.Snippet]
	if s == nil {
		t.Fatalf("no snippet for %+v", d)
	}
	last := s.Lines[len(s.Lines)-1]
	if !strings.HasPrefix(strings.TrimSpace(last), "Value(key any) any") || s.Truncated {
		t.Errorf("snippet ends %q (truncated %v), want the Value method", last, s.Truncated)
	}
	// The comment is longer than the cap: trimmed from its top, the lines kept are still numbered from Start.
	if s.CommentOmitted == 0 || len(s.Lines) != maxSnippetLines || s.Start != d.StartLine+s.CommentOmitted || s.Start+len(s.Lines)-1 != d.Line {
		t.Errorf("snippet start %d, %d lines, commentOmitted %d; def %+v", s.Start, len(s.Lines), s.CommentOmitted, d)
	}
	if !strings.HasPrefix(strings.TrimSpace(s.Lines[0]), "//") {
		t.Errorf("first line %q, want the comment nearest the method", s.Lines[0])
	}
}

// §18.8.14 whole-file peek: an external def records where its file sits
// under the hover cache root — a module-cache file as it is, a standard
// library file through the one copy of GOROOT/src made for its version.
func TestExternalCachePath(t *testing.T) {
	var cacheRoot string
	tokens, loc := locateAll(t, repoSrc, depSrc, func(l *defLocator) {
		cacheRoot = filepath.Dir(l.paths.modCache) // <dir>/mod: the root is <dir>
		l.paths.cacheRoot = cacheRoot
	})
	if d := defOf(t, tokens, repoSrc, "Do", 0); d.CachePath != "mod/example.com/dep@v1.0.0/dep.go" {
		t.Errorf("module def cachePath = %q", d.CachePath)
	}
	if d := defOf(t, tokens, repoSrc, "Hello", 1); d.CachePath != "" {
		t.Errorf("repo def has a cachePath: %+v", d)
	}
	_ = loc

	src := "package p\n\nimport \"context\"\n\nfunc get(ctx context.Context) any {\n\treturn ctx.Value(1)\n}\n"
	tokens, loc = locateAll(t, src, "package dep\n", func(l *defLocator) {
		l.paths.cacheRoot = filepath.Join(t.TempDir(), "cache")
		cacheRoot = l.paths.cacheRoot
	})
	d := defOf(t, tokens, src, "Value", 0)
	if d.CachePath != "go/goroot/go1.99/src/context/context.go" {
		t.Fatalf("std def cachePath = %q (%+v)", d.CachePath, d)
	}
	copied, err := os.ReadFile(filepath.Join(cacheRoot, filepath.FromSlash(d.CachePath)))
	if err != nil {
		t.Fatal(err)
	}
	if lines := strings.Split(string(copied), "\n"); len(lines) < d.Line || !strings.Contains(lines[d.Line-1], "Value(key any) any") {
		t.Errorf("copied context.go has no Value at line %d", d.Line)
	}
	// Only what a definition can be in: no tests, no testdata.
	for _, gone := range []string{"context/context_test.go", "go/build/testdata"} {
		if _, err := os.Stat(filepath.Join(cacheRoot, "go", "goroot", "go1.99", "src", filepath.FromSlash(gone))); err == nil {
			t.Errorf("%s was copied", gone)
		}
	}
	// No temp dir left behind.
	entries, _ := os.ReadDir(filepath.Join(cacheRoot, "go", "goroot", "go1.99"))
	if len(entries) != 1 || entries[0].Name() != "src" {
		t.Errorf("goroot/go1.99 holds %v", entries)
	}
}

func TestStdlibCopyIsMadeOnce(t *testing.T) {
	goroot := t.TempDir()
	writeTree(t, filepath.Join(goroot, "src"), map[string]string{"a/a.go": "package a\n"})
	root := t.TempDir()
	l := newDefLocator(pathRewriter{goroot: goroot, goVersion: "go1.99", cacheRoot: root})
	first := l.stdlibSource(root)
	if first == "" {
		t.Fatal("no copy")
	}
	// Another run sees the copy and does not touch it.
	other := newDefLocator(pathRewriter{goroot: filepath.Join(goroot, "missing"), goVersion: "go1.99", cacheRoot: root})
	if got := other.stdlibSource(root); got != first {
		t.Errorf("second run = %q, want %q", got, first)
	}
	// A version that could escape the cache gets no copy.
	bad := newDefLocator(pathRewriter{goroot: goroot, goVersion: "../x", cacheRoot: root})
	if got := bad.stdlibSource(root); got != "" {
		t.Errorf("version ../x copied to %q", got)
	}
}

func TestFitSnippet(t *testing.T) {
	lines := []string{"// a", "// b", "// c", "func F() {", "\t…", "}"}
	// Short: unchanged.
	if s := fitSnippet(10, lines, 3, 4, 40, 4096); s.Start != 10 || len(s.Lines) != 6 || s.CommentOmitted != 0 || s.Truncated || s.ElidedAt != 4 {
		t.Errorf("short = %+v", s)
	}
	// Four lines: the whole declaration, then the comment line nearest it.
	if s := fitSnippet(10, lines, 3, 4, 4, 4096); s.Start != 12 || strings.Join(s.Lines, "|") != "// c|func F() {|\t…|}" || s.CommentOmitted != 2 || s.Truncated || s.ElidedAt != 2 {
		t.Errorf("tight = %+v", s)
	}
	// A body longer than the cap: the signature and the start of the body, no comment.
	long := []string{"// doc", "type S struct {", "\tA int", "\tB int", "\tC int", "}"}
	if s := fitSnippet(1, long, 1, 0, 3, 4096); s.Start != 2 || strings.Join(s.Lines, "|") != "type S struct {|\tA int|\tB int" || !s.Truncated || s.CommentOmitted != 1 {
		t.Errorf("long body = %+v", s)
	}
	// The byte cap trims the comment the same way.
	if s := fitSnippet(1, lines, 3, 4, 40, 25); s.Lines[0] != "// c" || s.CommentOmitted != 2 {
		t.Errorf("bytes = %+v", s)
	}
}

func TestSnippetCaps(t *testing.T) {
	// 4 KB per snippet: twelve wide lines of ~400 bytes.
	long := "package dep\n\n// Big.\ntype Big struct {\n"
	for i := 0; i < 12; i++ {
		long += fmt.Sprintf("\tF%02d int // %s\n", i, strings.Repeat("x", 380))
	}
	long += "}\n\nfunc Do(n int) int { return n }\n\nfunc One() int { return 1 }\n"
	src := "package p\n\nimport \"example.com/dep\"\n\nvar b dep.Big\nvar _ = dep.Do(1)\nvar _ = dep.One()\n"
	tokens, loc := locateAll(t, src, long, nil)
	big := loc.snippets[defOf(t, tokens, src, "Big", 0).Snippet]
	size := 0
	for _, l := range big.Lines {
		size += len(l) + 1
	}
	if big == nil || !big.Truncated || size > maxSnippetBytes || len(big.Lines) < 5 {
		t.Fatalf("big snippet = %d lines, %d bytes, truncated %v", len(big.Lines), size, big.Truncated)
	}

	// The per-run count: past it, defs keep their range but have no snippet.
	tokens, loc = locateAll(t, src, long, func(l *defLocator) { l.maxCount = 1 })
	if d := defOf(t, tokens, src, "Big", 0); d.Snippet == "" {
		t.Errorf("first snippet missing: %+v", d)
	}
	if d := defOf(t, tokens, src, "Do", 0); d.Snippet != "" || d.EndLine == 0 {
		t.Errorf("over the count: %+v, want a range and no snippet", d)
	}

	// The per-run bytes.
	tokens, loc = locateAll(t, src, long, func(l *defLocator) { l.maxTotal = 100 })
	if d := defOf(t, tokens, src, "Big", 0); d.Snippet != "" {
		t.Errorf("over the bytes: %+v", d)
	}
	if d := defOf(t, tokens, src, "One", 0); d.Snippet == "" || loc.snippetBytes > 100 {
		t.Errorf("a small one still fits: %+v (%d bytes)", d, loc.snippetBytes)
	}
}

func TestStandardLibrarySnippet(t *testing.T) {
	src := "package p\n\nimport \"strings\"\n\nvar _, _, _ = strings.Cut(\"a=b\", \"=\")\n"
	tokens, loc := locateAll(t, src, "package dep\n", nil)
	cut := defOf(t, tokens, src, "Cut", 0)
	if !strings.HasPrefix(cut.External, "std@") || cut.Path != "strings/strings.go" {
		t.Fatalf("Cut def = %+v", cut)
	}
	if cut.StartLine == 0 || cut.StartLine >= cut.Line || cut.EndLine <= cut.Line {
		t.Errorf("Cut range %d–%d around line %d", cut.StartLine, cut.EndLine, cut.Line)
	}
	s := loc.snippets[cut.Snippet]
	if s == nil || s.Start != cut.StartLine || !strings.HasPrefix(s.Lines[0], "//") || s.Lines[len(s.Lines)-2] != "\t…" {
		t.Errorf("Cut snippet = %+v", s)
	}
}

func keys[V any](m map[string]V) []string { return sortedKeys(m) }
