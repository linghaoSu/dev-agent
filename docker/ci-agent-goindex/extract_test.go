package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func writeTree(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for name, content := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// TestExtractEndToEnd drives `extract` on a base and a head checkout the way
// the server does: a type error and a vet printf finding on head, the same
// pre-existing error on both sides (moved down a line), a file outside any
// module, and a file excluded by its build constraint.
func TestExtractEndToEnd(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	dir := t.TempDir()
	base, head := filepath.Join(dir, "base"), filepath.Join(dir, "head")
	gomod := "module example.com/m\n\ngo 1.22\n"
	writeTree(t, base, map[string]string{
		"svc/go.mod": gomod,
		"svc/a.go": `package svc

var broken int = "old"

func Hello() string { return "hi" }
`,
	})
	writeTree(t, head, map[string]string{
		"svc/go.mod": gomod,
		"svc/a.go": `package svc

import "fmt"

var broken int = "old"

// Hello greets. Twice.
func Hello() string { return fmt.Sprintf("%d", "hi") }

var n int = "new"
`,
		"svc/other_windows.go": "//go:build windows\n\npackage svc\n",
		"loose/x.go":           "package loose\n",
	})
	files := []fileRequest{
		{Path: "svc/a.go", Lines: []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}, Added: []int{3, 7, 8, 10}},
		{Path: "svc/other_windows.go", Lines: []int{1, 2, 3}},
		{Path: "loose/x.go", Lines: []int{1}},
	}
	req := extractRequest{
		Head:             sideRequest{Dir: head, Files: files},
		Base:             &sideRequest{Dir: base, Files: []fileRequest{{Path: "svc/a.go", As: "svc/a.go"}}},
		MaxTokensPerFile: 5000,
	}
	raw, _ := json.Marshal(req)
	reqPath := filepath.Join(dir, "request.json")
	if err := os.WriteFile(reqPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := runExtract([]string{reqPath})
	if err != nil {
		t.Fatal(err)
	}
	res := got.(extractResult)
	if !strings.HasPrefix(res.Go["version"], "go1.") {
		t.Errorf("go version = %q", res.Go["version"])
	}

	a := res.Head.Files["svc/a.go"]
	if a == nil || len(a.Tokens) == 0 {
		t.Fatalf("no tokens for svc/a.go: %+v", res.Head)
	}
	var hello, sprintf *hoverToken
	for i := range a.Tokens {
		switch {
		case a.Tokens[i].Line == 8 && a.Tokens[i].Hover == "func Hello() string":
			hello = &a.Tokens[i]
		case a.Tokens[i].Line == 8 && strings.HasPrefix(a.Tokens[i].Hover, "func fmt.Sprintf("):
			sprintf = &a.Tokens[i]
		}
	}
	if hello == nil || hello.Doc != "Hello greets." || hello.Def == nil || hello.Def.Path != "svc/a.go" || hello.Def.Line != 8 {
		t.Errorf("Hello token = %+v", hello)
	}
	if sprintf == nil || sprintf.Def == nil || !strings.HasPrefix(sprintf.Def.External, "std@go1.") || sprintf.Def.Path != "fmt/print.go" {
		t.Errorf("Sprintf token = %+v", sprintf)
	}
	// §18.8.14: the repo def has its range from loaded syntax; the standard
	// library one (export data only) is parsed from GOROOT and stored as a snippet.
	if hello != nil && hello.Def != nil && (hello.Def.StartLine != 7 || hello.Def.EndLine != 8 || hello.Def.Snippet != "") {
		t.Errorf("Hello def = %+v, want range 7–8 and no snippet", hello.Def)
	}
	if sprintf != nil && sprintf.Def != nil {
		d := sprintf.Def
		s := res.Head.Snippets[d.Snippet]
		if d.StartLine == 0 || d.StartLine > d.Line || d.EndLine <= d.Line || s == nil || s.Start != d.StartLine ||
			!strings.HasPrefix(s.Lines[len(s.Lines)-3], "func Sprintf(") || s.Lines[len(s.Lines)-2] != "\t…" {
			t.Errorf("Sprintf def = %+v, snippet %+v", d, s)
		}
	}

	var typeErrors, vet int
	for _, d := range res.Head.Diagnostics {
		if d.Path != "svc/a.go" {
			t.Errorf("diagnostic on a file not asked for: %+v", d)
		}
		switch d.Source {
		case "go":
			typeErrors++
		case "vet":
			vet++
			if d.Code != "printf" || d.Line != 8 || d.Severity != "warning" {
				t.Errorf("vet diagnostic = %+v", d)
			}
		}
	}
	// "old" on line 5 and "new" on line 10. Vet does not run on a package with
	// type errors, which the result notes instead.
	if typeErrors != 2 {
		t.Errorf("head type errors = %d, want 2: %+v", typeErrors, res.Head.Diagnostics)
	}
	if res.Base == nil || len(res.Base.Diagnostics) != 1 || res.Base.Diagnostics[0].Line != 3 {
		t.Errorf("base diagnostics = %+v", res.Base)
	}
	reasons := map[string]string{}
	for _, u := range res.Head.Unindexed {
		reasons[u.Path] = u.Reason
	}
	if reasons["loose/x.go"] != "没有 go.mod" {
		t.Errorf("loose/x.go reason = %q", reasons["loose/x.go"])
	}
	if !strings.Contains(reasons["svc/other_windows.go"], "构建约束") {
		t.Errorf("other_windows.go reason = %q", reasons["svc/other_windows.go"])
	}
	_ = vet
}

// TestExtractVetFindings: with no type errors, `go vet` runs and its printf
// finding comes back as a `vet printf` warning on the right line.
func TestExtractVetFindings(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	head := t.TempDir()
	writeTree(t, head, map[string]string{
		"go.mod": "module example.com/v\n\ngo 1.22\n",
		"a.go": `package v

import "fmt"

func F() string {
	return fmt.Sprintf("%d", "x")
}
`,
	})
	out := loadSide(sideRequest{Dir: head, Files: []fileRequest{{Path: "a.go", Lines: []int{6}}}}, true, 5000, nil)
	if len(out.notes) != 0 {
		t.Errorf("notes = %v", out.notes)
	}
	if len(out.diagnostics) != 1 || out.diagnostics[0].Source != "vet" || out.diagnostics[0].Code != "printf" || out.diagnostics[0].Line != 6 || out.diagnostics[0].Col != 22 || out.diagnostics[0].Len != 2 {
		t.Fatalf("diagnostics = %+v", out.diagnostics)
	}
}

// TestExtractUnresolvedImports: a package importing what the module cache
// does not have (missing code generation) still yields the other hovers, a
// note with the count, and — when prepare reported a download failure — no
// import-resolution diagnostics.
func TestExtractUnresolvedImports(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	head := t.TempDir()
	writeTree(t, head, map[string]string{
		"go.mod": "module example.com/g\n\ngo 1.22\n",
		"a.go": `package g

import pb "example.com/g/gen/pb"

var X = pb.Thing

func Y() int { return 1 }
`,
	})
	side := sideRequest{Dir: head, Files: []fileRequest{{Path: "a.go", Lines: []int{5, 7}}}, DependenciesIncomplete: true}
	out := loadSide(side, true, 5000, nil)
	if len(out.notes) == 0 || !strings.Contains(strings.Join(out.notes, ";"), "1 个包未解析") {
		t.Errorf("notes = %v", out.notes)
	}
	for _, d := range out.diagnostics {
		if unresolvedImport(d.Message) != "" {
			t.Errorf("import diagnostic kept although dependencies are incomplete: %+v", d)
		}
	}
	found := false
	for _, tok := range out.files["a.go"].Tokens {
		if tok.Hover == "func Y() int" {
			found = true
		}
	}
	if !found {
		t.Errorf("tokens = %+v, want Y's hover", out.files["a.go"])
	}
}

// TestExtractBaseDeletedLines: §18.8.15 base files with `lines` (the deleted
// lines) get hovers too, keyed by the head path, defs on base paths; base
// files without lines still give diagnostics only.
func TestExtractBaseDeletedLines(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	dir := t.TempDir()
	base, head := filepath.Join(dir, "base"), filepath.Join(dir, "head")
	gomod := "module example.com/m\n\ngo 1.22\n"
	writeTree(t, base, map[string]string{
		"go.mod": gomod,
		"old/a.go": `package old

// Legacy is gone on head.
func Legacy(n int) string { return "x" }

var used = Legacy(1)
`,
		"old/b.go": "package old\n\nvar B = 1\n",
	})
	writeTree(t, head, map[string]string{
		"go.mod":   gomod,
		"new/a.go": "package old\n\nvar used = 2\n",
		"new/b.go": "package old\n\nvar B = 2\n",
	})
	req := extractRequest{
		Head: sideRequest{Dir: head, Files: []fileRequest{{Path: "new/a.go", Lines: []int{3}}, {Path: "new/b.go", Lines: []int{3}}}},
		Base: &sideRequest{Dir: base, Files: []fileRequest{
			{Path: "old/a.go", As: "new/a.go", Lines: []int{4, 6}},
			{Path: "old/b.go", As: "new/b.go"},
		}},
		MaxTokensPerFile: 5000,
	}
	raw, _ := json.Marshal(req)
	reqPath := filepath.Join(dir, "request.json")
	if err := os.WriteFile(reqPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := runExtract([]string{reqPath})
	if err != nil {
		t.Fatal(err)
	}
	res := got.(extractResult)
	if res.Base == nil || res.Base.Files == nil {
		t.Fatalf("no base files: %+v", res.Base)
	}
	if _, ok := res.Base.Files["new/b.go"]; ok {
		t.Errorf("base file without deleted lines got hovers")
	}
	a := res.Base.Files["new/a.go"]
	if a == nil {
		t.Fatalf("no base tokens under the head path: %+v", res.Base.Files)
	}
	var call *hoverToken
	for i := range a.Tokens {
		if a.Tokens[i].Line != 4 && a.Tokens[i].Line != 6 {
			t.Errorf("token off the deleted lines: %+v", a.Tokens[i])
		}
		if a.Tokens[i].Line == 6 && strings.HasPrefix(a.Tokens[i].Hover, "func Legacy(") {
			call = &a.Tokens[i]
		}
	}
	if call == nil || call.Def == nil || call.Def.Path != "old/a.go" || call.Def.Line != 4 || call.Doc != "Legacy is gone on head." {
		t.Errorf("Legacy call token = %+v", call)
	}
}

// TestExtractFullFile: §18.8.17 a `full` head file gets tokens on every line,
// a file past fullMaxLines keeps to its diff lines, and the token cap cuts
// the other lines before the diff's.
func TestExtractFullFile(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	dir := t.TempDir()
	head := filepath.Join(dir, "head")
	writeTree(t, head, map[string]string{
		"go.mod": "module example.com/m\n\ngo 1.22\n",
		"p/a.go": "package p\n\ntype Task struct{ ID string }\n\nfunc Load(id string) Task { return Task{ID: id} }\n\nvar One = Load(\"1\")\n",
		"p/b.go": "package p\n\nvar Two = Load(\"2\")\n",
	})
	run := func(req extractRequest) extractResult {
		t.Helper()
		raw, _ := json.Marshal(req)
		reqPath := filepath.Join(dir, "request.json")
		if err := os.WriteFile(reqPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		got, err := runExtract([]string{reqPath})
		if err != nil {
			t.Fatal(err)
		}
		return got.(extractResult)
	}
	linesOf := func(fr *fileResult) map[int]bool {
		out := map[int]bool{}
		if fr != nil {
			for _, tok := range fr.Tokens {
				out[tok.Line] = true
			}
		}
		return out
	}

	res := run(extractRequest{
		Head:             sideRequest{Dir: head, Files: []fileRequest{{Path: "p/a.go", Lines: []int{7}, Added: []int{7}, Full: true}, {Path: "p/b.go", Lines: []int{3}}}},
		MaxTokensPerFile: 5000,
	})
	if !res.Head.Full {
		t.Errorf("head.full not set")
	}
	if got := linesOf(res.Head.Files["p/a.go"]); !got[3] || !got[5] || !got[7] {
		t.Errorf("full file lines = %v, want 3, 5 and 7", got)
	}
	if got := linesOf(res.Head.Files["p/b.go"]); len(got) != 1 || !got[3] {
		t.Errorf("non-full file lines = %v, want only 3", got)
	}

	limit := 3
	res = run(extractRequest{
		Head:             sideRequest{Dir: head, Files: []fileRequest{{Path: "p/a.go", Lines: []int{7}, Added: []int{7}, Full: true}}},
		MaxTokensPerFile: 5000,
		FullMaxLines:     &limit,
	})
	if got := linesOf(res.Head.Files["p/a.go"]); len(got) != 1 || !got[7] {
		t.Errorf("over-long file lines = %v, want only 7", got)
	}
	if len(res.Head.UnchangedOmitted) != 1 || res.Head.UnchangedOmitted[0].Path != "p/a.go" || res.Head.UnchangedOmitted[0].Lines != 7 {
		t.Errorf("unchangedOmitted = %+v", res.Head.UnchangedOmitted)
	}

	res = run(extractRequest{
		Head:             sideRequest{Dir: head, Files: []fileRequest{{Path: "p/a.go", Lines: []int{7}, Added: []int{7}, Full: true}}},
		MaxTokensPerFile: 3,
	})
	a := res.Head.Files["p/a.go"]
	onDiff := 0
	for _, tok := range a.Tokens {
		if tok.Line == 7 {
			onDiff++
		}
	}
	if len(a.Tokens) != 3 || onDiff != 2 || !a.UnchangedTruncated || a.Truncated {
		t.Errorf("capped full file = %+v", a)
	}
}
