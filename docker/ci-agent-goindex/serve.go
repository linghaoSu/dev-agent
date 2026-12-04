package main

// §18.8.19 serve mode: a long-lived process per (project, sha) answering the
// definition peek's whole-file lookups — quick info at any position of a
// checkout, module-cache or GOROOT file, and references of the definition
// there — one JSON request per stdin line, one answer per stdout line. Loaded
// packages are kept and reused by directory.

import (
	"bufio"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/tools/go/packages"
)

type serveInit struct {
	Dir       string `json:"dir"`
	CacheRoot string `json:"cacheRoot,omitempty"`
}

type serveRequest struct {
	ID           any    `json:"id"`
	Kind         string `json:"kind"`
	File         string `json:"file"`
	Line         int    `json:"line"`
	Col          int    `json:"col"`
	MaxPerSymbol int    `json:"maxPerSymbol,omitempty"`
	// From is the repo path the chain started from: its module is searched when the file is outside the repo.
	From string `json:"from,omitempty"`
}

type serveAnswer struct {
	ID     any           `json:"id"`
	Status string        `json:"status"`
	Reason string        `json:"reason,omitempty"`
	Token  *hoverToken   `json:"token,omitempty"`
	Def    *hoverDef     `json:"def,omitempty"`
	Set    *referenceSet `json:"set,omitempty"`
	Scope  []string      `json:"scope,omitempty"`
}

type lookupServer struct {
	root  string
	env   goEnv
	paths pathRewriter
	defs  *defLocator
	// Packages loaded for a directory (with their test variants).
	pkgs map[string][]*packages.Package
	// Packages whose files a syntax lookup may reach, by declaring file.
	syntaxOf map[*token.File]*ast.File
}

func newLookupServer(init serveInit) *lookupServer {
	root, _ := filepath.Abs(init.Dir)
	if resolved, err := filepath.EvalSymlinks(root); err == nil {
		root = resolved
	}
	modules := []string{}
	if mod := findGoMod(root); mod != "" {
		modules = append(modules, mod)
	}
	env := goEnvironment(root, modules)
	paths := pathRewriter{root: root, modCache: env.modCache, goroot: env.goroot, goVersion: env.version, cacheRoot: init.CacheRoot}
	return &lookupServer{root: root, env: env, paths: paths, defs: newDefLocator(paths), pkgs: map[string][]*packages.Package{}, syntaxOf: map[*token.File]*ast.File{}}
}

// findGoMod is the nearest directory at or above dir holding a go.mod.
func findGoMod(dir string) string {
	for d := dir; ; d = filepath.Dir(d) {
		if _, err := os.Stat(filepath.Join(d, "go.mod")); err == nil {
			return d
		}
		if parent := filepath.Dir(d); parent == d {
			return ""
		}
	}
}

// load returns the packages of file's directory, loading them once.
func (s *lookupServer) load(file string) ([]*packages.Package, error) {
	dir := filepath.Dir(file)
	if pkgs, ok := s.pkgs[dir]; ok {
		return pkgs, nil
	}
	work := findGoMod(dir)
	if work == "" {
		work = dir
	}
	mode := packages.NeedName | packages.NeedFiles | packages.NeedCompiledGoFiles | packages.NeedSyntax |
		packages.NeedTypes | packages.NeedTypesInfo | packages.NeedImports | packages.NeedModule
	pkgs, err := packages.Load(&packages.Config{Mode: mode, Dir: work, Tests: true}, "file="+file)
	if err != nil {
		return nil, err
	}
	s.pkgs[dir] = pkgs
	for _, p := range pkgs {
		for _, f := range p.Syntax {
			if tf := p.Fset.File(f.Pos()); tf != nil {
				s.syntaxOf[tf] = f
			}
		}
	}
	return pkgs, nil
}

// at finds the identifier of file covering line and (UTF-16) col, with its package and syntax.
func (s *lookupServer) at(file string, line, col int) (*packages.Package, *ast.File, *ast.Ident, error) {
	pkgs, err := s.load(file)
	if err != nil {
		return nil, nil, nil, err
	}
	src, _ := os.ReadFile(file)
	starts := lineOffsets(src)
	for _, p := range pkgs {
		if p.TypesInfo == nil {
			continue
		}
		for i, f := range p.Syntax {
			if i >= len(p.CompiledGoFiles) || p.CompiledGoFiles[i] != file {
				continue
			}
			var found *ast.Ident
			ast.Inspect(f, func(n ast.Node) bool {
				if found != nil {
					return false
				}
				id, ok := n.(*ast.Ident)
				if !ok {
					return true
				}
				pos := p.Fset.Position(id.Pos())
				if pos.Line != line {
					return true
				}
				start := utf16Column(src, starts, pos.Line, pos.Column)
				if start <= col && col < start+utf16Len(id.Name) {
					found = id
				}
				return true
			})
			if found != nil {
				return p, f, found, nil
			}
		}
	}
	return nil, nil, nil, nil
}

func (s *lookupServer) locate(fset *token.FileSet, obj types.Object) *hoverDef {
	return s.defs.locate(fset, obj, s.syntaxOf[fset.File(obj.Pos())])
}

func (s *lookupServer) handle(req serveRequest) serveAnswer {
	answer := serveAnswer{ID: req.ID}
	file := req.File
	if resolved, err := filepath.EvalSymlinks(file); err == nil {
		file = resolved
	}
	p, f, id, err := s.at(file, req.Line, req.Col)
	if err != nil {
		answer.Status, answer.Reason = "unavailable", "Go 包加载失败："+truncate(s.paths.message(firstLine(err.Error())), 200)
		return answer
	}
	if id == nil {
		answer.Status = "none"
		return answer
	}
	obj := p.TypesInfo.Uses[id]
	if obj == nil {
		obj = p.TypesInfo.Defs[id]
	}
	if obj == nil {
		answer.Status = "none"
		return answer
	}
	switch req.Kind {
	case "quickinfo":
		src, _ := os.ReadFile(file)
		tokens := fileTokens(f, tokenContext{
			fset: p.Fset, pkg: p.Types, info: p.TypesInfo, docs: docsOf(p), lines: map[int]bool{req.Line: true},
			src: src, locate: s.locate,
		})
		for i := range tokens {
			if tokens[i].Col <= req.Col && req.Col < tokens[i].Col+tokens[i].Len {
				answer.Status, answer.Token = "ready", &tokens[i]
				return answer
			}
		}
		answer.Status = "none"
	case "references":
		def := s.locate(p.Fset, obj)
		if def == nil {
			answer.Status = "none"
			return answer
		}
		queue := newReferenceQueue()
		queue.offer(p.Fset, obj, def, 1)
		// The repo module to search: the file's own when it is in the repo, else the one of the
		// file the chain started from (a dependency's users are in the repo's module). Not the repo
		// root's: a module may sit in a subdirectory (copilot !257).
		var modules []loadedModule
		mod := ""
		if _, inRepo := within(s.root, file); inRepo {
			mod = findGoMod(filepath.Dir(file))
		} else if req.From != "" {
			mod = findGoMod(filepath.Dir(filepath.Join(s.root, filepath.FromSlash(req.From))))
		}
		if _, inRepo := within(s.root, mod); mod == "" || !inRepo {
			answer.Status, answer.Reason = "unavailable", "没有找到这个仓库里的 Go 模块，无法查询引用"
			return answer
		}
		module := loadedModule{dir: mod}
		if _, inModule := within(mod, file); inModule {
			module.pkgs = s.pkgs[filepath.Dir(file)]
		}
		modules = append(modules, module)
		out := findReferences(s.root, modules, queue, referencesRequest{BudgetMs: 10_000, MaxPerSymbol: req.MaxPerSymbol}, nil)
		answer.Def = def
		answer.Scope = out.scope
		key := referenceKey(def)
		if set, ok := out.references[key]; ok {
			answer.Status, answer.Set = "ready", set
		} else {
			answer.Status, answer.Reason = "skipped", out.skipped[key]
			if answer.Reason == "" {
				answer.Reason = "error"
			}
		}
	default:
		answer.Status, answer.Reason = "unavailable", "unknown kind "+req.Kind
	}
	return answer
}

// runServe: `ci-agent-goindex serve <init.json>`.
func runServe(args []string) error {
	if len(args) != 1 {
		return fmt.Errorf("serve needs one init file")
	}
	var init serveInit
	if err := readJSON(args[0], &init); err != nil {
		return err
	}
	s := newLookupServer(init)
	out := json.NewEncoder(os.Stdout)
	if err := out.Encode(map[string]any{"ready": true, "go": s.env.version}); err != nil {
		return err
	}
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for in.Scan() {
		line := strings.TrimSpace(in.Text())
		if line == "" {
			continue
		}
		var req serveRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			continue
		}
		answer := s.handle(req)
		if err := out.Encode(answer); err != nil {
			return err
		}
	}
	return in.Err()
}
