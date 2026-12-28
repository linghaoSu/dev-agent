package supervisor

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Only Git patches cross attempts. Configuration, ignored files and runtime state remain in the original volume.
type MRWorkspace struct {
	BaseSHA string `json:"baseSha"`
	Staged  []byte `json:"staged"`
	Work    []byte `json:"work"`
}

func (r *Runner) mrWorkspace(base string) (*MRWorkspace, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	if !r.verifyHead(ctx, base) {
		return nil, errors.New("unexpected MR head")
	}
	tree, err := r.candidateGitRead(ctx, "write-tree")
	if err != nil || !gitCandidateSHA.MatchString(tree) {
		return nil, errors.New("invalid MR index")
	}
	dir, err := os.MkdirTemp("", "mr-index-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	if err := os.Chown(dir, agentID, agentID); err != nil {
		return nil, err
	}
	index := "GIT_INDEX_FILE=" + filepath.Join(dir, "index")
	run := func(args ...string) ([]byte, error) {
		cmd := r.candidateGit(ctx, args...)
		cmd.Env = append(cmd.Env, index)
		var buf bytes.Buffer
		cmd.Stdout = &boundedWriter{writer: &buf, remaining: 8 << 20}
		err := cmd.Run()
		return buf.Bytes(), err
	}
	if _, err := run("read-tree", tree); err != nil {
		return nil, err
	}
	diff := []string{"diff", "--binary", "--full-index", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"}
	staged, err := run(append(diff, "--cached", base, "--")...)
	if err != nil {
		return nil, err
	}
	args := []string{"add", "-N", "--", "."}
	for _, name := range []string{".ci-agent", ".codex", ".claude", ".config", ".ssh", ".codegraph", "node_modules", ".env*", ".npmrc", ".netrc", "auth.json"} {
		args = append(args, ":(exclude,glob)**/"+name, ":(exclude,glob)**/"+name+"/**")
	}
	if _, err := run(args...); err != nil {
		return nil, err
	}
	work, err := run(append(diff, "--")...)
	if err != nil || len(staged)+len(work) > 8<<20 {
		return nil, errors.New("cannot preserve MR changes")
	}
	return &MRWorkspace{BaseSHA: base, Staged: staged, Work: work}, nil
}

func (r *Runner) saveMRWorkspace(base string) string {
	value, err := r.mrWorkspace(base)
	if err != nil {
		return ""
	}
	data, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	file, err := os.CreateTemp(r.output, ".workspace-*")
	if err != nil {
		return ""
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if errors.Join(err, file.Chmod(0640), file.Sync(), file.Close()) != nil ||
		os.Rename(file.Name(), filepath.Join(r.output, "mr-workspace.json")) != nil {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (r *Runner) importMRWorkspace(base string, saved *MRWorkspace) bool {
	if saved.BaseSHA != base || len(saved.Staged)+len(saved.Work) > 8<<20 {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	for i, patch := range [][]byte{saved.Staged, saved.Work} {
		if len(patch) == 0 {
			continue
		}
		args := []string{"apply", "--whitespace=nowarn"}
		if i == 0 {
			args = append(args, "--index")
		}
		cmd := r.candidateGit(ctx, args...)
		cmd.Stdin = bytes.NewReader(patch)
		if cmd.Run() != nil {
			return false
		}
	}
	restored, err := r.mrWorkspace(base)
	return err == nil && bytes.Equal(saved.Staged, restored.Staged) && bytes.Equal(saved.Work, restored.Work)
}
