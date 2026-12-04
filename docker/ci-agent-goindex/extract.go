package main

import (
	"flag"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/tools/go/packages"
)

// extractRequest mirrors the TS extractor's request (docker/ci-agent-hover-ts.mjs).
type extractRequest struct {
	Head             sideRequest  `json:"head"`
	Base             *sideRequest `json:"base,omitempty"`
	MaxTokensPerFile int          `json:"maxTokensPerFile"`
	// CacheRoot is the hover cache root (<REVIEW_VIEW_HOVER_ROOT>/cache), the
	// same path here as on the server: dependency defs record where their file
	// sits under it (hoverDef.CachePath), §18.8.14.
	CacheRoot string `json:"cacheRoot,omitempty"`
	// FullMaxLines: §18.8.17 a `full` file longer than this keeps to its diff lines (default 5000; 0 = no limit).
	FullMaxLines *int `json:"fullMaxLines,omitempty"`
	// References asks for the §18.8.18 pass on the head side; nil skips it.
	References *referencesRequest `json:"references,omitempty"`
}

// defaultFullMaxLines is FullMaxLines when the request has none (§18.8.17).
const defaultFullMaxLines = 5000

type sideRequest struct {
	Dir   string        `json:"dir"`
	Files []fileRequest `json:"files"`
	// DependenciesIncomplete: prepare could not download every module, so
	// import-resolution errors say nothing about the change and are dropped.
	DependenciesIncomplete bool `json:"dependenciesIncomplete,omitempty"`
	// cacheRoot is extractRequest.CacheRoot, handed down to the side.
	cacheRoot string
	// fullMaxLines is extractRequest.FullMaxLines (head side only).
	fullMaxLines int
}

func anyFull(files []fileRequest) bool {
	for _, f := range files {
		if f.Full {
			return true
		}
	}
	return false
}

type fileRequest struct {
	Path string `json:"path"`
	// Lines: head files' shown lines; base files' deleted lines (§18.8.15).
	Lines []int `json:"lines,omitempty"`
	Added []int `json:"added,omitempty"`
	// Full: §18.8.17 every line of the head file, `Lines` (the diff's) first under the token cap.
	Full bool `json:"full,omitempty"`
	// As is the head path of a base-side file (renames); diagnostics are reported under it.
	As string `json:"as,omitempty"`
}

// diagnostic is ExtractedDiagnostic of apps/server/src/review-view-hover-index.ts.
type diagnostic struct {
	Path     string `json:"path"`
	Line     int    `json:"line"`
	Col      int    `json:"col,omitempty"`
	Len      int    `json:"len,omitempty"`
	Severity string `json:"severity"`
	Code     string `json:"code,omitempty"`
	Message  string `json:"message"`
	Source   string `json:"source"`
}

type unindexed struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

type fileResult struct {
	Tokens    []hoverToken `json:"tokens"`
	Truncated bool         `json:"truncated,omitempty"`
	// UnchangedTruncated: §18.8.17 the cap cut only lines outside the diff.
	UnchangedTruncated bool `json:"unchangedTruncated,omitempty"`
}

// omittedFile is a `full` file whose lines outside the diff were not asked (§18.8.17).
type omittedFile struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
	Lines  int    `json:"lines"`
}

type headResult struct {
	Files       map[string]*fileResult `json:"files"`
	Diagnostics []diagnostic           `json:"diagnostics"`
	Unindexed   []unindexed            `json:"unindexed"`
	Notes       []string               `json:"notes,omitempty"`
	// Full: this extractor knew `full` (§18.8.17); UnchangedOmitted the files left at their diff lines.
	Full             bool          `json:"full,omitempty"`
	UnchangedOmitted []omittedFile `json:"unchangedOmitted,omitempty"`
	// Snippets are the dependency declarations defs point at (§18.8.14).
	Snippets map[string]*hoverSnippet `json:"snippets,omitempty"`
	// §18.8.18 the references pass: sets by referenceKey, what it left out and why, what it searched.
	References        map[string]*referenceSet `json:"references,omitempty"`
	ReferencesSkipped map[string]string        `json:"referencesSkipped,omitempty"`
	ReferencesScope   []string                 `json:"referencesScope,omitempty"`
}

type baseResult struct {
	Diagnostics []diagnostic `json:"diagnostics"`
	Failed      []unindexed  `json:"failed"`
	// Files: §18.8.15 hovers on the deleted lines, keyed by head path; defs are base paths.
	Files     map[string]*fileResult `json:"files,omitempty"`
	Unindexed []unindexed            `json:"unindexed,omitempty"`
}

type extractResult struct {
	Go     map[string]string `json:"go"`
	Head   headResult        `json:"head"`
	Base   *baseResult       `json:"base,omitempty"`
	Timing map[string]int64  `json:"timing"`
}

func runExtract(args []string) (any, error) {
	fs := flag.NewFlagSet("extract", flag.ContinueOnError)
	toolchain := fs.String("toolchain", "", "toolchain prepare selected; a newer one than this binary's hands over to the rebuilt extractor")
	binDir := fs.String("bin-dir", "", "where prepare put rebuilt extractors")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	if fs.NArg() != 1 {
		return nil, fmt.Errorf("extract needs one request file")
	}
	if *toolchain != "" && newerToolchain(*toolchain, runtime.Version()) {
		bin := filepath.Join(*binDir, extractorBinaryName(*toolchain))
		if _, err := os.Stat(bin); err != nil {
			return nil, fmt.Errorf("没有针对 %s 编译的提取器", *toolchain)
		}
		return nil, syscall.Exec(bin, []string{bin, "extract", fs.Arg(0)}, os.Environ())
	}
	var req extractRequest
	if err := readJSON(fs.Arg(0), &req); err != nil {
		return nil, err
	}
	if req.MaxTokensPerFile <= 0 {
		req.MaxTokensPerFile = 5000
	}
	timing := map[string]int64{}
	started := time.Now()
	req.Head.cacheRoot = req.CacheRoot
	req.Head.fullMaxLines = defaultFullMaxLines
	if req.FullMaxLines != nil {
		req.Head.fullMaxLines = *req.FullMaxLines
	}
	head := loadSide(req.Head, true, req.MaxTokensPerFile, req.References)
	timing["headMs"] = time.Since(started).Milliseconds()
	timing["loadMs"] = head.loadMs
	timing["vetMs"] = head.vetMs
	if req.References != nil {
		timing["referencesMs"] = head.referencesMs
	}
	res := extractResult{
		Go: map[string]string{"version": head.goVersion},
		Head: headResult{
			Files:            head.files,
			Diagnostics:      head.diagnostics,
			Unindexed:        head.unindexed,
			Notes:            head.notes,
			Snippets:         head.snippets,
			Full:             anyFull(req.Head.Files),
			UnchangedOmitted: head.omitted,
		},
		Timing: timing,
	}
	if head.references != nil {
		if len(head.references.references) > 0 {
			res.Head.References = head.references.references
		}
		if len(head.references.skipped) > 0 {
			res.Head.ReferencesSkipped = head.references.skipped
		}
		res.Head.ReferencesScope = head.references.scope
	}
	if req.Base != nil && len(req.Base.Files) > 0 {
		baseStarted := time.Now()
		withLines := map[string]bool{} // head paths of base files with deleted lines
		for _, f := range req.Base.Files {
			if len(f.Lines) > 0 {
				withLines[headPathOf(f)] = true
			}
		}
		req.Base.cacheRoot = req.CacheRoot
		base := loadSide(*req.Base, len(withLines) > 0, req.MaxTokensPerFile, nil)
		timing["baseMs"] = time.Since(baseStarted).Milliseconds()
		res.Base = &baseResult{Diagnostics: base.diagnostics, Failed: base.unindexed}
		if res.Base.Failed == nil {
			res.Base.Failed = []unindexed{}
		}
		if len(withLines) > 0 {
			res.Base.Files = map[string]*fileResult{}
			for path, fr := range base.files {
				if withLines[path] {
					res.Base.Files[path] = fr
				}
			}
			for _, u := range base.unindexed {
				if withLines[u.Path] {
					res.Base.Unindexed = append(res.Base.Unindexed, u)
				}
			}
		}
	}
	return res, nil
}

type sideOutcome struct {
	goVersion   string
	files       map[string]*fileResult
	diagnostics []diagnostic
	unindexed   []unindexed
	notes       []string
	snippets    map[string]*hoverSnippet
	omitted     []omittedFile
	loadMs      int64
	vetMs       int64
	// §18.8.18, when asked for.
	references   *referencesOutcome
	referencesMs int64
}

// lineCount is the number of lines of src, a final newline not starting another.
func lineCount(src []byte) int {
	if len(src) == 0 {
		return 0
	}
	n := strings.Count(string(src), "\n")
	if src[len(src)-1] != '\n' {
		n++
	}
	return n
}

// capTokens keeps at most max tokens (position order). §18.8.17 a `full`
// file keeps every token on its diff lines first and cuts only the others,
// marking that `UnchangedTruncated`.
func capTokens(tokens []hoverToken, diff map[int]bool, full bool, max int) *fileResult {
	fr := &fileResult{Tokens: tokens}
	if len(tokens) <= max {
		return fr
	}
	if !full {
		fr.Tokens, fr.Truncated = tokens[:max], true
		return fr
	}
	onDiff := 0
	for _, t := range tokens {
		if diff[t.Line] {
			onDiff++
		}
	}
	room := max - onDiff
	if room < 0 {
		room = 0
	}
	kept := make([]hoverToken, 0, max)
	for _, t := range tokens {
		if diff[t.Line] {
			if len(kept) < max {
				kept = append(kept, t)
			} else {
				fr.Truncated = true
			}
			continue
		}
		if room > 0 {
			kept = append(kept, t)
			room--
		} else {
			fr.UnchangedTruncated = true
		}
	}
	fr.Tokens = kept
	return fr
}

// headPathOf is the path a side's file is reported under: its head path.
func headPathOf(f fileRequest) string {
	if f.As != "" {
		return f.As
	}
	return f.Path
}

// loadSide indexes one checkout: hovers (head; base only for deleted lines,
// §18.8.15) and diagnostics of the requested files, keyed by their head path.
func loadSide(side sideRequest, withTokens bool, maxTokens int, refs *referencesRequest) sideOutcome {
	out := sideOutcome{files: map[string]*fileResult{}, diagnostics: []diagnostic{}, unindexed: []unindexed{}, goVersion: runtime.Version()}
	root, _ := filepath.Abs(side.Dir)
	// go list reports resolved paths (macOS /var → /private/var, symlinked work dirs).
	if resolved, err := filepath.EvalSymlinks(root); err == nil {
		root = resolved
	}
	type wanted struct {
		req  fileRequest
		head string
		abs  string
	}
	byAbs := map[string]wanted{}
	modules := map[string]map[string]bool{} // module dir -> "./pkg" patterns
	for _, f := range side.Files {
		headPath := headPathOf(f)
		abs := filepath.Join(root, filepath.FromSlash(f.Path))
		if _, err := os.Stat(abs); err != nil {
			out.unindexed = append(out.unindexed, unindexed{headPath, "文件不存在"})
			continue
		}
		mod := moduleRoot(root, filepath.Dir(abs))
		if mod == "" {
			out.unindexed = append(out.unindexed, unindexed{headPath, "没有 go.mod"})
			continue
		}
		byAbs[abs] = wanted{req: f, head: headPath, abs: abs}
		if modules[mod] == nil {
			modules[mod] = map[string]bool{}
		}
		rel, _ := filepath.Rel(mod, filepath.Dir(abs))
		modules[mod]["./"+filepath.ToSlash(rel)] = true
	}

	env := goEnvironment(root, sortedKeys(modules))
	if env.version != "" {
		out.goVersion = env.version
	}
	paths := pathRewriter{root: root, modCache: env.modCache, goroot: env.goroot, goVersion: out.goVersion, cacheRoot: side.cacheRoot}
	defs := newDefLocator(paths)
	sources := map[string][]byte{}
	source := func(abs string) []byte {
		if src, ok := sources[abs]; ok {
			return src
		}
		src, _ := os.ReadFile(abs)
		sources[abs] = src
		return src
	}
	unresolved := map[string]bool{}
	done := map[string]bool{}
	var queue *referenceQueue
	if refs != nil && withTokens {
		queue = newReferenceQueue()
	}
	var loaded []loadedModule
	changed := map[string]map[int]bool{}
	loadErr := map[string]string{} // package dir -> first list error

	for _, mod := range sortedKeys(modules) {
		patterns := sortedKeys(modules[mod])
		loadStarted := time.Now()
		mode := packages.NeedName | packages.NeedFiles | packages.NeedCompiledGoFiles | packages.NeedSyntax |
			packages.NeedTypes | packages.NeedTypesInfo | packages.NeedImports | packages.NeedModule
		pkgs, err := packages.Load(&packages.Config{Mode: mode, Dir: mod, Tests: true}, patterns...)
		out.loadMs += time.Since(loadStarted).Milliseconds()
		if err != nil {
			reason := "Go 包加载失败：" + truncate(paths.message(firstLine(err.Error())), 200)
			for abs, w := range byAbs {
				if moduleRoot(root, filepath.Dir(abs)) == mod {
					out.unindexed = append(out.unindexed, unindexed{w.head, reason})
					done[abs] = true
				}
			}
			continue
		}
		if queue != nil {
			loaded = append(loaded, loadedModule{dir: mod, pkgs: pkgs})
		}
		// The loaded syntax of the declaring file, when it is one of these packages.
		syntaxOf := map[*token.File]*ast.File{}
		for _, p := range pkgs {
			for _, f := range p.Syntax {
				if tf := p.Fset.File(f.Pos()); tf != nil {
					syntaxOf[tf] = f
				}
			}
		}
		locate := func(fset *token.FileSet, obj types.Object) *hoverDef {
			return defs.locate(fset, obj, syntaxOf[fset.File(obj.Pos())])
		}
		seenDiag := map[string]bool{}
		moduleHadErrors := false
		for _, p := range pkgs {
			for _, e := range p.Errors {
				// `go list -export` repeats the compiler's output ("# pkg\nfile:l:c: msg"),
				// which go/types reports again as a TypeError; keep the latter.
				if e.Kind == packages.ListError && strings.HasPrefix(e.Msg, "# ") {
					continue
				}
				moduleHadErrors = true
				if pkg := unresolvedImport(e.Msg); pkg != "" {
					unresolved[pkg] = true
					if side.DependenciesIncomplete {
						continue
					}
				}
				file, line, col := splitPos(e.Pos)
				if e.Kind == packages.ListError && file == "" {
					for _, f := range p.GoFiles {
						if _, ok := loadErr[filepath.Dir(f)]; !ok {
							loadErr[filepath.Dir(f)] = paths.message(e.Msg)
						}
					}
					if len(p.GoFiles) == 0 && p.Module != nil && p.Module.Dir != "" {
						dir := filepath.Join(p.Module.Dir, strings.TrimPrefix(p.PkgPath, p.Module.Path))
						if _, ok := loadErr[dir]; !ok {
							loadErr[dir] = paths.message(e.Msg)
						}
					}
					continue
				}
				w, ok := byAbs[file]
				if !ok {
					continue
				}
				key := fmt.Sprintf("%s|%d|%d|%s", file, line, col, e.Msg)
				if seenDiag[key] {
					continue
				}
				seenDiag[key] = true
				src := source(file)
				out.diagnostics = append(out.diagnostics, diagnostic{
					Path:     w.head,
					Line:     line,
					Col:      utf16Column(src, lineOffsets(src), line, col),
					Severity: "error",
					Message:  paths.message(e.Msg),
					Source:   "go",
				})
			}
			if !withTokens || p.TypesInfo == nil {
				for _, abs := range p.CompiledGoFiles {
					if _, ok := byAbs[abs]; ok {
						done[abs] = true
					}
				}
				continue
			}
			docIndex := docsOf(p)
			for i, f := range p.Syntax {
				if i >= len(p.CompiledGoFiles) {
					break
				}
				abs := p.CompiledGoFiles[i]
				w, ok := byAbs[abs]
				// The same file is in p and in "p [p.test]"; the first one wins.
				if !ok || done[abs] {
					continue
				}
				done[abs] = true
				lines := map[int]bool{}
				for _, l := range w.req.Lines {
					lines[l] = true
				}
				src := source(abs)
				full := w.req.Full
				if full && side.fullMaxLines > 0 {
					if n := lineCount(src); n > side.fullMaxLines {
						full = false
						out.omitted = append(out.omitted, omittedFile{Path: w.head, Reason: fmt.Sprintf("超过 %d 行", side.fullMaxLines), Lines: n})
					}
				}
				added := map[int]bool{}
				for _, l := range w.req.Added {
					added[l] = true
				}
				changed[w.head] = added
				tc := tokenContext{
					fset: p.Fset, pkg: p.Types, info: p.TypesInfo, docs: docIndex, lines: lines, all: full,
					src: src, locate: locate, added: added,
				}
				if queue != nil {
					tc.offer = queue.offer
				}
				tokens := fileTokens(f, tc)
				fr := capTokens(tokens, lines, full, maxTokens)
				if fr.Tokens == nil {
					fr.Tokens = []hoverToken{}
				}
				out.files[w.head] = fr
			}
		}
		vetStarted := time.Now()
		vetted, vetErr := runVet(mod, patterns)
		out.vetMs += time.Since(vetStarted).Milliseconds()
		// vet stops at a package that does not type-check; those errors are
		// reported already (and unresolved packages noted), so that alone is
		// no reason to call the index partial.
		if vetErr != "" && !moduleHadErrors {
			out.notes = append(out.notes, "go vet 未能运行："+truncate(paths.message(vetErr), 200))
		}
		for _, v := range vetted {
			w, ok := byAbs[v.file]
			if !ok {
				continue
			}
			src := source(v.file)
			starts := lineOffsets(src)
			col := utf16Column(src, starts, v.line, v.col)
			length := 0
			if v.endLine == v.line && v.endCol > v.col {
				length = utf16Column(src, starts, v.line, v.endCol) - col
			}
			out.diagnostics = append(out.diagnostics, diagnostic{
				Path:     w.head,
				Line:     v.line,
				Col:      col,
				Len:      length,
				Severity: "warning",
				Code:     v.analyzer,
				Message:  paths.message(v.message),
				Source:   "vet",
			})
		}
	}
	for abs, w := range byAbs {
		if done[abs] {
			continue
		}
		reason := "构建约束排除了这个文件（GOOS、GOARCH 或 build tag）"
		if msg, ok := loadErr[filepath.Dir(abs)]; ok {
			reason = "Go 包加载失败：" + truncate(firstLine(msg), 200)
		}
		out.unindexed = append(out.unindexed, unindexed{w.head, reason})
	}
	if len(defs.snippets) > 0 {
		out.snippets = defs.snippets
	}
	if queue != nil {
		started := time.Now()
		found := findReferences(root, loaded, queue, *refs, changed)
		out.references = &found
		out.referencesMs = time.Since(started).Milliseconds()
	}
	if len(unresolved) > 0 {
		out.notes = append(out.notes, fmt.Sprintf("%d 个包未解析（缺少代码生成或子模块）", len(unresolved)))
	}
	sort.Slice(out.unindexed, func(i, j int) bool { return out.unindexed[i].Path < out.unindexed[j].Path })
	sort.SliceStable(out.diagnostics, func(i, j int) bool {
		a, b := out.diagnostics[i], out.diagnostics[j]
		if a.Path != b.Path {
			return a.Path < b.Path
		}
		return a.Line < b.Line
	})
	return out
}

// docsOf indexes the doc comments of the package's own syntax (dependencies'
// docs would need their syntax too: §18.8.8, 10–18 s instead of 1–2 s).
func docsOf(p *packages.Package) map[token.Pos]string {
	docs := map[token.Pos]string{}
	for _, f := range p.Syntax {
		collectDocs(f, docs)
	}
	return docs
}

type goEnv struct {
	version  string
	goroot   string
	modCache string
}

// goEnvironment asks the toolchain the modules use (GOTOOLCHAIN is set by the
// server) for its version, GOROOT and module cache, to label defs outside the repo.
func goEnvironment(root string, modules []string) goEnv {
	dir := root
	if len(modules) > 0 {
		dir = modules[0]
	}
	out, err := goCommand(dir, nil, time.Minute, "env", "GOVERSION", "GOROOT", "GOMODCACHE")
	if err != nil {
		return goEnv{}
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	for len(lines) < 3 {
		lines = append(lines, "")
	}
	return goEnv{version: strings.TrimSpace(lines[0]), goroot: strings.TrimSpace(lines[1]), modCache: strings.TrimSpace(lines[2])}
}

// pathRewriter turns runner paths into what the page shows (§18.8.8 risk 8).
type pathRewriter struct {
	root, modCache, goroot, goVersion string
	// cacheRoot is extractRequest.CacheRoot; "" records no CachePath.
	cacheRoot string
}

func (r pathRewriter) def(filename string, line int) *hoverDef {
	if rel, ok := within(r.root, filename); ok {
		return &hoverDef{Path: rel, Line: line}
	}
	if rel, ok := within(r.modCache, filename); ok {
		// <GOMODCACHE>/github.com/!foo/bar@v1.2.3/pkg/x.go
		if at := strings.Index(rel, "@"); at >= 0 {
			if slash := strings.Index(rel[at:], "/"); slash >= 0 {
				return &hoverDef{External: unescapeModulePath(rel[:at+slash]), Path: rel[at+slash+1:], Line: line}
			}
		}
		return &hoverDef{External: "module cache", Path: rel, Line: line}
	}
	// Export data records standard library files as "$GOROOT/src/…".
	if rest, ok := strings.CutPrefix(filepath.ToSlash(filename), "$GOROOT/src/"); ok {
		return &hoverDef{External: "std@" + r.goVersion, Path: rest, Line: line}
	}
	if rel, ok := within(filepath.Join(r.goroot, "src"), filename); ok {
		return &hoverDef{External: "std@" + r.goVersion, Path: rel, Line: line}
	}
	return nil
}

func (r pathRewriter) message(msg string) string {
	for _, prefix := range []string{r.root, r.modCache, r.goroot} {
		if prefix != "" {
			msg = strings.ReplaceAll(msg, prefix+string(filepath.Separator), "")
		}
	}
	return msg
}

func within(dir, file string) (string, bool) {
	if dir == "" {
		return "", false
	}
	rel, err := filepath.Rel(dir, file)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

// unescapeModulePath undoes the module cache's case encoding ("!foo" → "Foo").
func unescapeModulePath(p string) string {
	var b strings.Builder
	upper := false
	for _, r := range p {
		switch {
		case r == '!':
			upper = true
		case upper:
			b.WriteString(strings.ToUpper(string(r)))
			upper = false
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

var unresolvedPatterns = []*regexp.Regexp{
	regexp.MustCompile(`could not import (\S+)`),
	regexp.MustCompile(`no required module provides package (\S+?)[;:]`),
	regexp.MustCompile(`cannot find package "?([^"\s]+)"?`),
	regexp.MustCompile(`missing go\.sum entry for module providing package (\S+?)[;:)\s]`),
	regexp.MustCompile(`package (\S+) is not in (?:std|GOROOT)`),
}

// unresolvedImport is the package path an import-resolution error is about, else "".
func unresolvedImport(msg string) string {
	for _, re := range unresolvedPatterns {
		if m := re.FindStringSubmatch(msg); m != nil {
			return strings.Trim(m[1], `"`)
		}
	}
	return ""
}

// splitPos parses "file:line:col", "file:line" or "" / "-".
func splitPos(pos string) (string, int, int) {
	parts := strings.Split(pos, ":")
	if len(parts) >= 3 {
		line, err1 := strconv.Atoi(parts[len(parts)-2])
		col, err2 := strconv.Atoi(parts[len(parts)-1])
		if err1 == nil && err2 == nil {
			return strings.Join(parts[:len(parts)-2], ":"), line, col
		}
	}
	if len(parts) >= 2 {
		if line, err := strconv.Atoi(parts[len(parts)-1]); err == nil {
			return strings.Join(parts[:len(parts)-1], ":"), line, 0
		}
	}
	return "", 0, 0
}

// moduleRoot is the nearest directory at or above dir (inside root) with a go.mod, else "".
func moduleRoot(root, dir string) string {
	for d := dir; ; d = filepath.Dir(d) {
		if _, ok := within(root, d); !ok {
			return ""
		}
		if _, err := os.Stat(filepath.Join(d, "go.mod")); err == nil {
			return d
		}
		if d == root {
			return ""
		}
	}
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
