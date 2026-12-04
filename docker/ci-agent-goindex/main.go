// Command ci-agent-goindex computes the Go part of a review view's hover index
// (docs/design/review-view-design.md §18.8.11). The server runs it in
// throwaway runner containers at the MR_REVIEW_VIEW prepare stage
// (apps/server/src/review-view-hover-go.ts); it is not an agent tool.
//
//	ci-agent-goindex prepare <request.json>                          (network on)
//	ci-agent-goindex extract [-toolchain goX.Y.Z] [-bin-dir DIR] <request.json>   (network off)
//	ci-agent-goindex serve <init.json>                               (network off, §18.8.19 lookups over stdin/stdout)
//	ci-agent-goindex refs <request.json>                             (network off, project-profile §2.6.6)
//	ci-agent-goindex version
//
// prepare downloads the modules of the touched Go modules and the toolchain
// they ask for, and rebuilds this extractor with that toolchain when it is
// newer than the one it was built with (§18.8.8 risk 2: the extractor must be
// at least as new as the export data it reads). It never compiles or runs the
// repository's code.
//
// extract loads the touched packages with golang.org/x/tools/go/packages and
// go/types, prints a gopls-style signature for every identifier on the diff
// lines, and collects type errors plus `go vet -json` findings. Its stdout is
// the same ExtractorResult JSON as docker/ci-agent-hover-ts.mjs, so the server
// merges both into one index.
//
// Both write a single JSON document to stdout; a failure is {"error": "..."}
// with exit status 1.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"runtime"
)

func main() {
	if len(os.Args) < 3 && !(len(os.Args) == 2 && os.Args[1] == "version") {
		fail(fmt.Errorf("usage: ci-agent-goindex prepare|extract [flags] <request.json>"))
	}
	var (
		out any
		err error
	)
	if len(os.Args) == 2 && os.Args[1] == "version" {
		fmt.Println(runtime.Version())
		return
	}
	if os.Args[1] == "serve" {
		// §18.8.19: answers stream on stdout themselves; nothing more to print.
		if err := runServe(os.Args[2:]); err != nil {
			fail(err)
		}
		return
	}
	switch os.Args[1] {
	case "prepare":
		out, err = runPrepare(os.Args[2:])
	case "extract":
		out, err = runExtract(os.Args[2:])
	case "refs":
		// project-profile-design §2.6.6: a consumer's uses of internal modules (network off, syntactic).
		out, err = runRefs(os.Args[2:])
	default:
		err = fmt.Errorf("unknown subcommand %q", os.Args[1])
	}
	if err != nil {
		fail(err)
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fail(err)
	}
}

func fail(err error) {
	_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"error": err.Error()})
	fmt.Fprintln(os.Stderr, "ci-agent-goindex:", err)
	os.Exit(1)
}

func readJSON(path string, into any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, into)
}
