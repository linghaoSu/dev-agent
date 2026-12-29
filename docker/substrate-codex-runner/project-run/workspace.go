package main

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"strings"
	"syscall"

	"github.com/linghaoSu/dev-agent/substrate-codex-runner/internal/toolpath"
)

func readFile(root *os.Root, name string) (file, error) {
	for i, r := range name {
		if r != '/' {
			continue
		}
		info, err := root.Lstat(name[:i])
		if err != nil {
			return file{}, err
		}
		if !info.IsDir() {
			return file{}, errors.New("unsafe parent directory")
		}
	}
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return file{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 || info.Size() > maxBytes {
		return file{}, errors.New("unsupported or oversized project file")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || len(data) > maxBytes {
		return file{}, errors.New("cannot read project file")
	}
	return file{name, data, info.Mode()&0111 != 0}, nil
}

func snapshot(root *os.Root, dir string) ([]file, error) {
	out, err := exec.Command("git", "-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate").Output()
	if err != nil {
		return nil, errors.New("cannot enumerate project files")
	}
	files := []file{}
	size := 0
	for name := range strings.SplitSeq(string(out), "\x00") {
		if !toolpath.Allowed(name) {
			continue
		}
		f, err := readFile(root, name)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("cannot synchronize %q: %w", name, err)
		}
		size += len(f.Content) + len(name)
		if size > maxBytes || len(files) >= 50_000 {
			return nil, errors.New("project exceeds synchronization limit")
		}
		files = append(files, f)
	}
	return files, nil
}

func ignoredPaths(dir string, names []string) (map[string]bool, error) {
	ignored := map[string]bool{}
	if len(names) == 0 {
		return ignored, nil
	}
	cmd := exec.Command("git", "-C", dir, "check-ignore", "--stdin", "-z")
	cmd.Stdin = strings.NewReader(strings.Join(names, "\x00") + "\x00")
	out, err := cmd.Output()
	if err != nil && (cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 1) {
		return nil, errors.New("cannot check ignored files")
	}
	for name := range strings.SplitSeq(string(out), "\x00") {
		ignored[name] = true
	}
	return ignored, nil
}

func checkCurrent(root *os.Root, name string, before map[string]file) error {
	expected, existed := before[name]
	current, err := readFile(root, name)
	if (!existed && os.IsNotExist(err)) || (existed && err == nil && expected.Executable == current.Executable && bytes.Equal(expected.Content, current.Content)) {
		return nil
	}
	return fmt.Errorf("write conflict, kept local changes to %q", name)
}

func replace(root *os.Root, data file, before map[string]file) error {
	parent := path.Dir(data.Path)
	if err := root.MkdirAll(parent, 0755); err != nil {
		return err
	}
	tmp := path.Join(parent, ".project-run-"+rand.Text())
	mode := os.FileMode(0644)
	if data.Executable {
		mode = 0755
	}
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	_, err = f.Write(data.Content)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err := checkCurrent(root, data.Path, before); err != nil {
		return err
	}
	if _, exists := before[data.Path]; !exists {
		return root.Link(tmp, data.Path)
	}
	return root.Rename(tmp, data.Path)
}

func apply(root *os.Root, dir string, original []file, res result) error {
	before := make(map[string]file, len(original))
	for _, f := range original {
		before[f.Path] = f
	}
	var added []string
	touched := map[string]bool{}
	for _, name := range res.Deleted {
		if _, ok := before[name]; !ok || touched[name] || !toolpath.Allowed(name) {
			return errors.New("invalid project deletion")
		}
		touched[name] = true
	}
	for _, f := range res.Files {
		if !toolpath.Allowed(f.Path) || touched[f.Path] || f.Content == nil {
			return errors.New("invalid project update")
		}
		touched[f.Path] = true
		if _, ok := before[f.Path]; !ok {
			added = append(added, f.Path)
		}
	}
	ignored, err := ignoredPaths(dir, added)
	if err != nil {
		return err
	}
	// Check the entire batch before applying any result, then check each target at replacement.
	for name := range touched {
		if !ignored[name] {
			if err := checkCurrent(root, name, before); err != nil {
				return err
			}
		}
	}
	for _, f := range res.Files {
		if !ignored[f.Path] {
			if err := replace(root, f, before); err != nil {
				return err
			}
		}
	}
	for _, name := range res.Deleted {
		if err := checkCurrent(root, name, before); err != nil {
			return err
		}
		if err := root.Remove(name); err != nil {
			return err
		}
	}
	return nil
}
