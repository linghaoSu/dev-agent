package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"time"
)

type vetFinding struct {
	file     string
	line     int
	col      int
	endLine  int
	endCol   int
	analyzer string
	message  string
}

// runVet runs `go vet -json` on the patterns of one module. The second result
// is why vet did not run (a package that does not load stops it, §18.8.8 risk 1).
func runVet(dir string, patterns []string) ([]vetFinding, string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "go", append([]string{"vet", "-json"}, patterns...)...)
	cmd.Dir = dir
	cmd.Env = os.Environ()
	var output bytes.Buffer
	cmd.Stdout = &output
	cmd.Stderr = &output
	err := cmd.Run()
	findings, rest := parseVetJSON(output.String())
	if err != nil && len(findings) == 0 {
		return nil, lastLine(rest, err)
	}
	return findings, ""
}

// parseVetJSON reads `go vet -json` output: "# pkg" headers, each followed by
// one JSON object {"pkg": {"analyzer": [{"posn": "file:l:c", "message": "…"}]}}.
// Whatever is not JSON (load errors) comes back as the second result.
func parseVetJSON(output string) ([]vetFinding, string) {
	var findings []vetFinding
	var rest []string
	dec := json.NewDecoder(strings.NewReader(output))
	for {
		offset := dec.InputOffset()
		var report map[string]map[string]json.RawMessage
		err := dec.Decode(&report)
		if err == nil {
			for _, analyzers := range report {
				for analyzer, raw := range analyzers {
					var items []struct {
						Posn    string `json:"posn"`
						End     string `json:"end"`
						Message string `json:"message"`
					}
					// An analyzer that failed reports {"error": "..."} instead of a list.
					if json.Unmarshal(raw, &items) != nil {
						continue
					}
					for _, item := range items {
						file, line, col := splitPos(item.Posn)
						finding := vetFinding{file: file, line: line, col: col, analyzer: analyzer, message: item.Message}
						if endFile, endLine, endCol := splitPos(item.End); endFile == file {
							finding.endLine, finding.endCol = endLine, endCol
						}
						findings = append(findings, finding)
					}
				}
			}
			continue
		}
		// Skip one line of non-JSON (a "# pkg" header or a load error) and go on.
		remaining := output[offset:]
		nl := strings.IndexByte(remaining, '\n')
		if nl < 0 {
			if line := strings.TrimSpace(remaining); line != "" && !strings.HasPrefix(line, "#") {
				rest = append(rest, line)
			}
			break
		}
		if line := strings.TrimSpace(remaining[:nl]); line != "" && !strings.HasPrefix(line, "#") {
			rest = append(rest, line)
		}
		dec = json.NewDecoder(strings.NewReader(remaining[nl+1:]))
		output = remaining[nl+1:]
	}
	return findings, strings.Join(rest, "\n")
}
