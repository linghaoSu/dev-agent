package main

import (
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestServeLookups (§18.8.19): quick info at any position of a repo file, in
// a package the hovers never loaded, and references of the definition there.
func TestServeLookups(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	head := t.TempDir()
	writeTree(t, head, map[string]string{
		"go.mod": "module example.com/s\n\ngo 1.22\n",
		"a/a.go": "package a\n\n// Hello greets.\nfunc Hello(name string) string { return \"hi \" + name }\n",
		"b/b.go": "package b\n\nimport \"example.com/s/a\"\n\nvar V = a.Hello(\"b\")\n",
	})
	s := newLookupServer(serveInit{Dir: head})
	b := filepath.Join(s.root, "b/b.go")
	answer := s.handle(serveRequest{ID: 1, Kind: "quickinfo", File: b, Line: 5, Col: 11})
	if answer.Status != "ready" || answer.Token == nil || !strings.Contains(answer.Token.Hover, "func a.Hello(name string) string") {
		t.Fatalf("quickinfo = %+v %+v", answer, answer.Token)
	}
	if def := answer.Token.Def; def == nil || def.Path != "a/a.go" || def.Line != 4 || def.Col != 6 {
		t.Fatalf("def = %+v", answer.Token.Def)
	}
	if none := s.handle(serveRequest{ID: 2, Kind: "quickinfo", File: b, Line: 5, Col: 1}); none.Status != "none" {
		t.Errorf("off an identifier = %+v", none)
	}
	// A position in the definition's own file, never loaded by a hover run.
	a := filepath.Join(s.root, "a/a.go")
	inA := s.handle(serveRequest{ID: 3, Kind: "quickinfo", File: a, Line: 4, Col: 12})
	if inA.Status != "ready" || !strings.Contains(inA.Token.Hover, "name string") {
		t.Fatalf("param = %+v %+v", inA, inA.Token)
	}
	refs := s.handle(serveRequest{ID: 4, Kind: "references", File: b, Line: 5, Col: 11})
	if refs.Status != "ready" || refs.Set == nil || refs.Set.Total != 1 || refs.Set.Refs[0].Path != "b/b.go" {
		t.Fatalf("references = %+v %+v", refs, refs.Set)
	}
}

// TestServeReferencesInSubdirectoryModule (copilot !257): the module sits in
// backend/, not at the repo root; references are searched there, and a
// dependency position is searched in the module of `from`.
func TestServeReferencesInSubdirectoryModule(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	head := t.TempDir()
	writeTree(t, head, map[string]string{
		"backend/go.mod": "module example.com/sub\n\ngo 1.22\n",
		"backend/a/a.go": "package a\n\nfunc Hello() string { return \"hi\" }\n",
		"backend/b/b.go": "package b\n\nimport \"example.com/sub/a\"\n\nvar V = a.Hello()\n",
	})
	s := newLookupServer(serveInit{Dir: head})
	refs := s.handle(serveRequest{ID: 1, Kind: "references", File: filepath.Join(s.root, "backend/a/a.go"), Line: 3, Col: 6})
	if refs.Status != "ready" || refs.Set == nil || refs.Set.Total != 1 || refs.Set.Refs[0].Path != "backend/b/b.go" {
		t.Fatalf("references = %+v %+v", refs, refs.Set)
	}
}
