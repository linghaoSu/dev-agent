package main

// `ci-agent-goindex refs <request.json>` (project-profile-design §2.6.6):
// where a Go consumer uses the packages of internal modules, for the
// dependency symbol scan. Syntactic only (go/parser, go/ast): it needs no
// module download and no network, so it runs on any checkout.
//
// Recorded per use:
//   - `alias.Name` selectors on an import of an internal module
//     (message types, constructors, enum values: `v1.ListUsersRequest`);
//   - methods called on a variable assigned from `alias.NewXxxClient(...)`
//     (`client.ListUsers(...)` → `XxxClient.ListUsers`);
//   - keys of composite literals of an internal type
//     (`v1.ListUsersRequest{PageSize: 1}` → `ListUsersRequest.PageSize`).

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

type refsRequest struct {
	// Dir is the checkout to walk.
	Dir string `json:"dir"`
	// Modules are the internal module paths (as `require`d, before `replace`).
	Modules []string `json:"modules"`
	// MaxFiles caps the walk; 0 means 20000.
	MaxFiles int `json:"maxFiles"`
}

type goRef struct {
	// Spec is the imported package path (`account.io/api/user/v1`).
	Spec string `json:"spec"`
	Name string `json:"name"`
	Line int    `json:"line"`
}

type refsResult struct {
	Files     map[string][]goRef `json:"files"`
	Parsed    int                `json:"parsed"`
	Skipped   int                `json:"skipped"`
	Truncated bool               `json:"truncated"`
}

var skippedDirs = map[string]bool{"vendor": true, "testdata": true, "node_modules": true, "third_party": true}

func runRefs(args []string) (any, error) {
	if len(args) != 1 {
		return nil, fmt.Errorf("usage: ci-agent-goindex refs <request.json>")
	}
	var req refsRequest
	if err := readJSON(args[0], &req); err != nil {
		return nil, err
	}
	return collectRefs(req)
}

// internalImport answers whether an import path belongs to one of the modules.
func internalImport(path string, modules []string) bool {
	for _, module := range modules {
		if path == module || strings.HasPrefix(path, module+"/") {
			return true
		}
	}
	return false
}

// defaultImportNames are the names a package may be used under without an
// alias. Without type information `…/user/v1` is ambiguous: protoc output is
// often a package literally named `v1`, while `/v2` can also be a module's
// major-version suffix (package `user`). Both are kept; a wrong one only
// matches when the file has a selector on it, which it then really uses.
func defaultImportNames(path string) []string {
	parts := strings.Split(path, "/")
	last := strings.ReplaceAll(parts[len(parts)-1], "-", "_")
	names := []string{last}
	if len(parts) > 1 && len(last) > 1 && last[0] == 'v' {
		if _, err := strconv.Atoi(last[1:]); err == nil {
			names = append(names, strings.ReplaceAll(parts[len(parts)-2], "-", "_"))
		}
	}
	return names
}

func collectRefs(req refsRequest) (*refsResult, error) {
	maxFiles := req.MaxFiles
	if maxFiles <= 0 {
		maxFiles = 20000
	}
	result := &refsResult{Files: map[string][]goRef{}}
	if len(req.Modules) == 0 {
		return result, nil
	}
	fset := token.NewFileSet()
	err := filepath.WalkDir(req.Dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		name := entry.Name()
		if entry.IsDir() {
			if path != req.Dir && (skippedDirs[name] || strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_")) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") || strings.HasSuffix(name, ".pb.go") {
			return nil
		}
		// Regular files only: a symlinked .go file would count a file twice or read outside the checkout (copilot !296).
		if !entry.Type().IsRegular() {
			return nil
		}
		if result.Parsed+result.Skipped >= maxFiles {
			result.Truncated = true
			return filepath.SkipAll
		}
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			result.Skipped++
			return nil
		}
		file, parseErr := parser.ParseFile(fset, path, src, parser.SkipObjectResolution)
		if parseErr != nil || file == nil {
			result.Skipped++
			return nil
		}
		result.Parsed++
		rel, _ := filepath.Rel(req.Dir, path)
		if refs := fileRefs(fset, file, req.Modules); len(refs) > 0 {
			result.Files[filepath.ToSlash(rel)] = refs
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// fileRefs collects one file's references to internal packages.
func fileRefs(fset *token.FileSet, file *ast.File, modules []string) []goRef {
	imports := map[string]string{} // local name -> import path
	// Every explicit import name first, external ones included: a guessed default name never takes
	// one another import binds (`user "other.example/sdk/user"`, copilot !296).
	explicit := map[string]bool{}
	for _, spec := range file.Imports {
		if spec.Name != nil {
			explicit[spec.Name.Name] = true
		}
	}
	for _, spec := range file.Imports {
		path, err := strconv.Unquote(spec.Path.Value)
		if err != nil || !internalImport(path, modules) {
			continue
		}
		if spec.Name != nil {
			if spec.Name.Name == "_" || spec.Name.Name == "." {
				continue
			}
			imports[spec.Name.Name] = path
		}
	}
	for _, spec := range file.Imports {
		path, err := strconv.Unquote(spec.Path.Value)
		if err != nil || spec.Name != nil || !internalImport(path, modules) {
			continue
		}
		for _, name := range defaultImportNames(path) {
			if _, taken := imports[name]; !taken && !explicit[name] {
				imports[name] = path
			}
		}
	}
	if len(imports) == 0 {
		return nil
	}
	var refs []goRef
	seen := map[string]bool{}
	add := func(spec, name string, pos token.Pos) {
		// The file's own line, not a `//line` directive's (copilot !296).
		line := fset.PositionFor(pos, false).Line
		// One reference per source position: two calls on one line are two (copilot !296).
		key := spec + "|" + name + "|" + strconv.Itoa(int(pos))
		if seen[key] {
			return
		}
		seen[key] = true
		refs = append(refs, goRef{Spec: spec, Name: name, Line: line})
	}
	// pkgSelector answers `alias.Name` for an internal import, else "", "".
	pkgSelector := func(expr ast.Expr) (string, string) {
		sel, ok := expr.(*ast.SelectorExpr)
		if !ok {
			return "", ""
		}
		ident, ok := sel.X.(*ast.Ident)
		if !ok {
			return "", ""
		}
		spec, ok := imports[ident.Name]
		if !ok {
			return "", ""
		}
		return spec, sel.Sel.Name
	}
	// typeOf answers the internal type a composite literal / pointer literal names.
	typeOf := func(expr ast.Expr) (string, string) {
		if star, ok := expr.(*ast.StarExpr); ok {
			expr = star.X
		}
		return pkgSelector(expr)
	}

	ast.Inspect(file, func(node ast.Node) bool {
		fn, ok := node.(*ast.FuncDecl)
		if !ok {
			if lit, ok := node.(*ast.FuncLit); ok {
				walkBody(lit.Body, pkgSelector, typeOf, add)
				return false
			}
			return true
		}
		if fn.Body != nil {
			walkBody(fn.Body, pkgSelector, typeOf, add)
		}
		// Parameter / result types still use the package.
		if fn.Type != nil {
			ast.Inspect(fn.Type, func(n ast.Node) bool {
				if spec, name := pkgSelector(asExpr(n)); spec != "" {
					add(spec, name, n.Pos())
					return false
				}
				return true
			})
		}
		return false
	})
	// Package-level declarations (types, vars) outside function bodies, composite literal keys
	// included (`var defaultRequest = &v1.GetUserRequest{Id: "1"}`, copilot !296).
	for _, decl := range file.Decls {
		if gen, ok := decl.(*ast.GenDecl); ok && gen.Tok != token.IMPORT {
			walkBody(gen, pkgSelector, typeOf, add)
		}
	}
	sort.SliceStable(refs, func(i, j int) bool { return refs[i].Line < refs[j].Line })
	return refs
}

func asExpr(node ast.Node) ast.Expr {
	expr, _ := node.(ast.Expr)
	return expr
}

// walkBody records selectors, client method calls and composite literal keys
// inside one function body. Client variables are tracked per body.
func walkBody(
	body ast.Node,
	pkgSelector func(ast.Expr) (string, string),
	typeOf func(ast.Expr) (string, string),
	add func(spec, name string, pos token.Pos),
) {
	if body == nil {
		return
	}
	clients := map[string][2]string{} // variable -> {spec, XxxClient}
	ast.Inspect(body, func(node ast.Node) bool {
		switch n := node.(type) {
		case *ast.AssignStmt:
			// x := v1.NewUsersClient(conn)
			for i, rhs := range n.Rhs {
				call, ok := rhs.(*ast.CallExpr)
				if !ok || i >= len(n.Lhs) {
					continue
				}
				spec, name := pkgSelector(call.Fun)
				if spec == "" || !strings.HasPrefix(name, "New") || !strings.HasSuffix(name, "Client") {
					continue
				}
				if ident, ok := n.Lhs[i].(*ast.Ident); ok && ident.Name != "_" {
					clients[ident.Name] = [2]string{spec, strings.TrimPrefix(name, "New")}
				}
			}
		case *ast.CallExpr:
			// client.ListUsers(ctx, req)
			if sel, ok := n.Fun.(*ast.SelectorExpr); ok {
				if ident, ok := sel.X.(*ast.Ident); ok {
					if client, ok := clients[ident.Name]; ok {
						add(client[0], client[1]+"."+sel.Sel.Name, sel.Sel.Pos())
					}
				}
			}
		case *ast.CompositeLit:
			// v1.ListUsersRequest{PageSize: 10}
			if spec, typeName := typeOf(n.Type); spec != "" {
				for _, elt := range n.Elts {
					if kv, ok := elt.(*ast.KeyValueExpr); ok {
						if key, ok := kv.Key.(*ast.Ident); ok {
							add(spec, typeName+"."+key.Name, key.Pos())
						}
					}
				}
			}
		case *ast.SelectorExpr:
			if spec, name := pkgSelector(n); spec != "" {
				add(spec, name, n.Pos())
			}
		}
		return true
	})
}
