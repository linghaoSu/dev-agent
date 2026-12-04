package main

import (
	"fmt"
	"os/exec"
	"strings"
	"testing"
)

// TestReferencesAcrossPackages (§18.8.18): a function changed in package a is
// used in b (which imports a, loaded only for the references) and in a's own
// test; c does not import a and is not searched. Uses on added lines sort
// first; writes, the enclosing function and the line text are recorded; a
// local variable's uses stay in its file.
func TestReferencesAcrossPackages(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	head := t.TempDir()
	writeTree(t, head, map[string]string{
		"go.mod": "module example.com/r\n\ngo 1.22\n",
		"a/a.go": `package a

var Count int

func Hello(name string) string {
	greeting := "hi " + name
	Count++
	return greeting
}

func caller() string { return Hello("x") }
`,
		"a/a_test.go": `package a

import "testing"

func TestHello(t *testing.T) {
	if Hello("y") == "" {
		t.Fatal("empty")
	}
}
`,
		"b/b.go": `package b

import "example.com/r/a"

type Server struct{}

func (s *Server) Greet() string {
	a.Count = 2
	return a.Hello("b") + a.Hello("c")
}
`,
		"c/c.go": `package c

func Hello() string { return "other" }
`,
	})
	side := sideRequest{Dir: head, Files: []fileRequest{{Path: "a/a.go", Lines: []int{3, 5, 6, 7, 8, 11}, Added: []int{5, 6, 11}}}}
	out := loadSide(side, true, 5000, &referencesRequest{})
	if out.references == nil {
		t.Fatal("no references outcome")
	}
	refs := out.references.references
	hello, ok := refs["a/a.go:5:6"]
	if !ok {
		keys := []string{}
		for k := range refs {
			keys = append(keys, k)
		}
		t.Fatalf("no set for Hello; keys = %v, skipped = %v", keys, out.references.skipped)
	}
	if hello.Total != 4 {
		t.Fatalf("Hello total = %d, refs = %+v", hello.Total, hello.Refs)
	}
	// The use on an added line (a.go:11) first, then by path.
	first := hello.Refs[0]
	if first.Path != "a/a.go" || first.Line != 11 || first.In != "caller" {
		t.Errorf("first = %+v", first)
	}
	var paths []string
	for _, r := range hello.Refs {
		paths = append(paths, r.Path)
		if r.Path == "c/c.go" {
			t.Errorf("c.Hello is another function: %+v", r)
		}
	}
	if strings.Join(paths, ",") != "a/a.go,a/a_test.go,b/b.go,b/b.go" {
		t.Errorf("paths = %v", paths)
	}
	inB := hello.Refs[2]
	if inB.In != "Server.Greet" || !strings.HasPrefix(inB.Text, "return a.Hello(") || inB.TextCol == nil || *inB.TextCol != 9 {
		t.Errorf("b ref = %+v", inB)
	}
	count, ok := refs["a/a.go:3:5"]
	if !ok || count.Total != 2 {
		t.Fatalf("Count = %+v", count)
	}
	writes := 0
	for _, r := range count.Refs {
		if r.Write {
			writes++
		}
	}
	if writes != 2 {
		t.Errorf("Count writes = %d (%+v)", writes, count.Refs)
	}
	greeting, ok := refs["a/a.go:6:2"]
	if !ok || greeting.Total != 1 || greeting.Refs[0].Line != 8 || greeting.Partial != "" {
		t.Errorf("greeting = %+v", greeting)
	}
	if len(out.references.scope) != 1 {
		t.Errorf("scope = %v", out.references.scope)
	}
}

// TestReferencesPackageCap: over MaxPackages, the importers left out make the
// package-scoped sets partial.
func TestReferencesPackageCap(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	head := t.TempDir()
	files := map[string]string{
		"go.mod": "module example.com/p\n\ngo 1.22\n",
		"a/a.go": "package a\n\nfunc F() int { return 1 }\n",
	}
	for _, name := range []string{"x", "y", "z"} {
		files[name+"/"+name+".go"] = "package " + name + "\n\nimport \"example.com/p/a\"\n\nvar V = a.F()\n"
	}
	writeTree(t, head, files)
	side := sideRequest{Dir: head, Files: []fileRequest{{Path: "a/a.go", Lines: []int{3}, Added: []int{3}}}}
	out := loadSide(side, true, 5000, &referencesRequest{MaxPackages: 2})
	set := out.references.references["a/a.go:3:6"]
	if set == nil || set.Total != 1 || set.Partial != "只搜索了 2 / 4 个包" {
		t.Fatalf("set = %+v", set)
	}
}

// TestReferencesFromCallerOnly (copilot !249): only the caller b/b.go changed;
// the definition's package a (loaded as a dependency, without syntax) and its
// test are still searched.
func TestReferencesFromCallerOnly(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go command")
	}
	t.Setenv("GOFLAGS", "-modcacherw")
	t.Setenv("GOPROXY", "off")
	t.Setenv("CGO_ENABLED", "0")
	head := t.TempDir()
	writeTree(t, head, map[string]string{
		"go.mod":      "module example.com/c\n\ngo 1.22\n",
		"a/a.go":      "package a\n\nfunc Hello() string { return \"hi\" }\n\nfunc twice() string { return Hello() + Hello() }\n",
		"a/a_test.go": "package a\n\nimport \"testing\"\n\nfunc TestHello(t *testing.T) { _ = Hello() }\n",
		"b/b.go":      "package b\n\nimport \"example.com/c/a\"\n\nvar V = a.Hello()\n",
	})
	side := sideRequest{Dir: head, Files: []fileRequest{{Path: "b/b.go", Lines: []int{5}, Added: []int{5}}}}
	out := loadSide(side, true, 5000, &referencesRequest{})
	set := out.references.references["a/a.go:3:6"]
	if set == nil {
		t.Fatalf("no set; keys = %v", out.references.references)
	}
	var places []string
	for _, r := range set.Refs {
		places = append(places, fmt.Sprintf("%s:%d", r.Path, r.Line))
	}
	if set.Total != 4 || strings.Join(places, ",") != "b/b.go:5,a/a.go:5,a/a.go:5,a/a_test.go:5" || set.Partial != "" {
		t.Errorf("set = %d %v partial=%q", set.Total, places, set.Partial)
	}
}
