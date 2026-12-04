package main

import (
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"strings"
	"testing"
)

// check type-checks one file of package `p` against the standard library
// (from source, so the test needs no export data) and returns its hover tokens on all lines.
func check(t *testing.T, src string) []hoverToken {
	t.Helper()
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "p.go", src, parser.ParseComments)
	if err != nil {
		t.Fatal(err)
	}
	info := &types.Info{
		Defs:      map[*ast.Ident]types.Object{},
		Uses:      map[*ast.Ident]types.Object{},
		Types:     map[ast.Expr]types.TypeAndValue{},
		Instances: map[*ast.Ident]types.Instance{},
	}
	conf := types.Config{Importer: importer.ForCompiler(fset, "source", nil)}
	pkg, err := conf.Check("example.com/p", fset, []*ast.File{f}, info)
	if err != nil {
		t.Fatal(err)
	}
	docs := map[token.Pos]string{}
	collectDocs(f, docs)
	lines := map[int]bool{}
	for i := 1; i <= strings.Count(src, "\n")+1; i++ {
		lines[i] = true
	}
	return fileTokens(f, tokenContext{fset: fset, pkg: pkg, info: info, docs: docs, lines: lines, src: []byte(src),
		locate: func(fset *token.FileSet, obj types.Object) *hoverDef {
			p := fset.Position(obj.Pos())
			return &hoverDef{Path: p.Filename, Line: p.Line}
		}})
}

// hoverAt is the hover of the n-th (0-based) token named name.
func hoverAt(t *testing.T, tokens []hoverToken, src, name string, n int) hoverToken {
	t.Helper()
	lines := strings.Split(src, "\n")
	seen := 0
	for _, tok := range tokens {
		text := []rune(lines[tok.Line-1])
		// Columns are UTF-16; the fixtures below are BMP-only, so runes match.
		if tok.Col-1+tok.Len <= len(text) && string(text[tok.Col-1:tok.Col-1+tok.Len]) == name {
			if seen == n {
				return tok
			}
			seen++
		}
	}
	t.Fatalf("no token %q #%d in %+v", name, n, tokens)
	return hoverToken{}
}

func TestHoverQualifiesByImportAlias(t *testing.T) {
	src := `package p

import nethttp "net/http"

var c nethttp.Client
`
	tok := hoverAt(t, check(t, src), src, "c", 0)
	if tok.Hover != "var c nethttp.Client" {
		t.Fatalf("hover = %q, want the file's import alias like gopls", tok.Hover)
	}
	pkg := hoverAt(t, check(t, src), src, "nethttp", 1)
	if pkg.Hover != `package http ("net/http")` {
		t.Fatalf("package hover = %q", pkg.Hover)
	}
}

func TestHoverShowsInstantiatedGenericSignature(t *testing.T) {
	src := `package p

import "strconv"

func Map[T, U any](xs []T, f func(T) U) []U { return nil }

var out = Map([]int{1}, strconv.Itoa)
`
	tok := hoverAt(t, check(t, src), src, "Map", 1)
	if tok.Hover != "func Map(xs []int, f func(int) string) []string" {
		t.Fatalf("hover = %q, want the instantiated signature", tok.Hover)
	}
	decl := hoverAt(t, check(t, src), src, "Map", 0)
	if decl.Hover != "func Map[T, U any](xs []T, f func(T) U) []U" {
		t.Fatalf("declaration hover = %q", decl.Hover)
	}
}

func TestHoverShowsConstantValue(t *testing.T) {
	src := `package p

// Max is the cap. It is a power of two.
const Max = 1 << 10

const Name = "go"

var _ = Max
`
	tokens := check(t, src)
	use := hoverAt(t, tokens, src, "Max", 1)
	if use.Hover != "const Max untyped int = 1024" {
		t.Fatalf("hover = %q", use.Hover)
	}
	if use.Doc != "Max is the cap." {
		t.Fatalf("doc = %q, want the first sentence", use.Doc)
	}
	if use.Def == nil || use.Def.Line != 4 {
		t.Fatalf("def = %+v, want line 4", use.Def)
	}
	if got := hoverAt(t, tokens, src, "Name", 0).Hover; got != `const Name untyped string = "go"` {
		t.Fatalf("string const hover = %q", got)
	}
}

func TestHoverMethodAndStructField(t *testing.T) {
	src := `package p

type T struct {
	// N counts.
	N int
}

func (t *T) Inc(by int) { t.N += by }
`
	tokens := check(t, src)
	if got := hoverAt(t, tokens, src, "Inc", 0).Hover; got != "func (*T).Inc(by int)" {
		t.Fatalf("method hover = %q", got)
	}
	field := hoverAt(t, tokens, src, "N", 1)
	if field.Hover != "field N int" || field.Doc != "N counts." {
		t.Fatalf("field = %+v", field)
	}
}

func TestColumnsAreUTF16(t *testing.T) {
	src := "package p\n\nvar s, x = \"中文😀\", 1\n"
	tok := hoverAt(t, check(t, src), src, "x", 0)
	if tok.Col != 8 || tok.Len != 1 {
		t.Fatalf("x at col %d len %d, want 8/1", tok.Col, tok.Len)
	}
	line := "\tv := \"😀\"; y"
	// "y" is at byte 14 (1-based); the emoji is 4 bytes but 2 UTF-16 units.
	if got := utf16Column([]byte(line), lineOffsets([]byte(line)), 1, 14); got != 12 {
		t.Fatalf("utf16Column = %d, want 12", got)
	}
}

func TestTruncateKeepsRunes(t *testing.T) {
	if got := truncate("ab中", 3); got != "ab" {
		t.Fatalf("truncate = %q", got)
	}
	if got := firstSentence("Does x.\nThen y. More."); got != "Does x." {
		t.Fatalf("firstSentence = %q", got)
	}
}

func TestDefLocations(t *testing.T) {
	r := pathRewriter{root: "/w/head", modCache: "/c/go/mod", goroot: "/usr/local/go", goVersion: "go1.27.1"}
	cases := []struct {
		file string
		want hoverDef
	}{
		{"/w/head/pkg/a.go", hoverDef{Path: "pkg/a.go", Line: 3}},
		{"/c/go/mod/github.com/!burnt!sushi/toml@v1.3.2/decode.go", hoverDef{External: "github.com/BurntSushi/toml@v1.3.2", Path: "decode.go", Line: 3}},
		{"/usr/local/go/src/fmt/print.go", hoverDef{External: "std@go1.27.1", Path: "fmt/print.go", Line: 3}},
		{"$GOROOT/src/fmt/print.go", hoverDef{External: "std@go1.27.1", Path: "fmt/print.go", Line: 3}},
	}
	for _, c := range cases {
		got := r.def(c.file, 3)
		if got == nil || *got != c.want {
			t.Errorf("def(%s) = %+v, want %+v", c.file, got, c.want)
		}
	}
	if got := r.def("/elsewhere/x.go", 1); got != nil {
		t.Errorf("def outside known roots = %+v, want nil", got)
	}
	if got := r.message("open /w/head/pkg/a.go: no such file"); got != "open pkg/a.go: no such file" {
		t.Errorf("message = %q", got)
	}
}

func TestParseVetJSON(t *testing.T) {
	out := `# example.com/p
{
	"example.com/p": {
		"printf": [
			{
				"posn": "/w/head/p/a.go:7:2",
				"end": "/w/head/p/a.go:7:5",
				"message": "fmt.Printf format %d has arg \"x\" of wrong type string"
			}
		],
		"unusedresult": {"error": "analysis failed"}
	}
}
# example.com/q
q/b.go:3:1: expected declaration, found oops
`
	findings, rest := parseVetJSON(out)
	if len(findings) != 1 || findings[0].file != "/w/head/p/a.go" || findings[0].line != 7 || findings[0].col != 2 || findings[0].analyzer != "printf" || findings[0].endCol != 5 {
		t.Fatalf("findings = %+v", findings)
	}
	if rest != "q/b.go:3:1: expected declaration, found oops" {
		t.Fatalf("rest = %q", rest)
	}
}

func TestUnresolvedImport(t *testing.T) {
	cases := map[string]string{
		`could not import gitlab.com/demo/api/pb (invalid package name: "")`:                 "gitlab.com/demo/api/pb",
		`no required module provides package example.com/gen; to add it:`:                           "example.com/gen",
		`missing go.sum entry for module providing package golang.org/x/text/cases (imported by p)`: "golang.org/x/text/cases",
		`undefined: x`: "",
	}
	for msg, want := range cases {
		if got := unresolvedImport(msg); got != want {
			t.Errorf("unresolvedImport(%q) = %q, want %q", msg, got, want)
		}
	}
}

func TestNewerToolchain(t *testing.T) {
	if !newerToolchain("go1.28.0", "go1.27.1") || newerToolchain("go1.27.1", "go1.27.1") || newerToolchain("", "go1.27.1") {
		t.Fatal("newerToolchain ordering")
	}
}

// A protoc-gen-go message: unexported bookkeeping fields, tags with quotes,
// a oneof interface field. gopls hovers it as its gofmt'ed declaration.
func TestHoverPrintsStructLikeGopls(t *testing.T) {
	src := `package p

import (
	"sync"
	"time"
)

type isReq_Source interface{ isReq_Source() }

type Req struct {
	state protoimpl
	// Positive workspace identifier.
	Workspace int32 ` + "`" + `protobuf:"varint,1,opt,name=workspace,proto3" json:"workspace,omitempty"` + "`" + `
	Source isReq_Source ` + "`" + `protobuf_oneof:"source"` + "`" + `
	Cluster       *string ` + "`" + `protobuf:"bytes,7,opt,name=cluster,proto3,oneof" json:"cluster,omitempty"` + "`" + `
	Deadline time.Duration
	sync.Mutex
	sizeCache int32
}

type protoimpl struct{}

var _ = &Req{Workspace: 42}
`
	got := hoverAt(t, check(t, src), src, "Req", 1).Hover
	want := "type Req struct {\n" +
		"\tstate     protoimpl\n" +
		"\tWorkspace int32        `protobuf:\"varint,1,opt,name=workspace,proto3\" json:\"workspace,omitempty\"`\n" +
		"\tSource    isReq_Source `protobuf_oneof:\"source\"`\n" +
		"\tCluster   *string      `protobuf:\"bytes,7,opt,name=cluster,proto3,oneof\" json:\"cluster,omitempty\"`\n" +
		"\tDeadline  time.Duration\n" +
		"\tsync.Mutex\n" +
		"\tsizeCache int32\n" +
		"}"
	if got != want {
		t.Fatalf("hover =\n%s\nwant\n%s", got, want)
	}
	if empty := hoverAt(t, check(t, src), src, "protoimpl", 1).Hover; empty != "type protoimpl struct{}" {
		t.Fatalf("empty struct hover = %q, want one line", empty)
	}
	if iface := hoverAt(t, check(t, src), src, "isReq_Source", 0).Hover; iface != "type isReq_Source interface {\n\tisReq_Source()\n}" {
		t.Fatalf("interface hover = %q", iface)
	}
}

func TestHoverPrintsGenericInterfaceAndAlias(t *testing.T) {
	src := `package p

import "io"

type Number interface{ ~int | ~float64 }

type ReadSizer interface {
	io.Reader
	Size(unit string) (int64, error)
}

type Pair[K comparable, V any] struct {
	Key K
	Val V
}

type Alias = Pair[string, int]

var _ Alias
var _ ReadSizer
func Sum[T Number](xs []T) T { return xs[0] }
`
	tokens := check(t, src)
	cases := map[string]string{
		"Number":    "type Number interface {\n\t~int | ~float64\n}",
		"ReadSizer": "type ReadSizer interface {\n\tio.Reader\n\tSize(unit string) (int64, error)\n}",
		"Pair":      "type Pair[K comparable, V any] struct {\n\tKey K\n\tVal V\n}",
		"Alias":     "type Alias = Pair[string, int]",
	}
	for name, want := range cases {
		if got := hoverAt(t, tokens, src, name, 0).Hover; got != want {
			t.Errorf("%s hover =\n%s\nwant\n%s", name, got, want)
		}
	}
}

// A declaration over the hover budget keeps whole members and counts the rest,
// instead of being cut mid-line.
func TestHoverLargeStructKeepsWholeFields(t *testing.T) {
	var b strings.Builder
	b.WriteString("package p\n\ntype Big struct {\n")
	for i := 0; i < 60; i++ {
		fmt.Fprintf(&b, "\tField%02d string `json:\"field_%02d,omitempty\"`\n", i, i)
	}
	b.WriteString("}\n\nvar _ Big\n")
	src := b.String()
	got := hoverAt(t, check(t, src), src, "Big", 1).Hover
	if len(got) > maxHoverBytes {
		t.Fatalf("hover is %d bytes, over %d", len(got), maxHoverBytes)
	}
	lines := strings.Split(got, "\n")
	if lines[0] != "type Big struct {" || lines[len(lines)-1] != "}" {
		t.Fatalf("hover not a closed declaration:\n%s", got)
	}
	kept := len(lines) - 3
	if want := fmt.Sprintf("\t// … 还有 %d 项未显示", 60-kept); lines[len(lines)-2] != want {
		t.Fatalf("last member line = %q, want %q", lines[len(lines)-2], want)
	}
	if lines[1] != "\tField00 string `json:\"field_00,omitempty\"`" {
		t.Fatalf("first field = %q", lines[1])
	}
}

func TestTagLiteral(t *testing.T) {
	if got := tagLiteral(`json:"a"`); got != "`json:\"a\"`" {
		t.Fatalf("tagLiteral = %s", got)
	}
	if got := tagLiteral("a`b"); got != "\"a`b\"" {
		t.Fatalf("tagLiteral with backquote = %s", got)
	}
}
