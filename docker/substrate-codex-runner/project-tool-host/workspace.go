package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"sort"
	"syscall"

	"github.com/linghaoSu/dev-agent/substrate-codex-runner/internal/toolpath"
)

type file struct {
	Path       string `json:"path"`
	Content    string `json:"content"`
	Executable bool   `json:"executable"`
}

type request struct {
	Files      []file   `json:"files"`
	Argv       []string `json:"argv"`
	Initialize string   `json:"initialize,omitempty"`
	Writable   bool     `json:"writable"`
}

type response struct {
	Started  *bool    `json:"started,omitempty"`
	ExitCode int      `json:"exitCode"`
	Stdout   string   `json:"stdout"`
	Stderr   string   `json:"stderr"`
	Files    []file   `json:"files,omitempty"`
	Deleted  []string `json:"deleted,omitempty"`
}

func notStarted(message string) response {
	no := false
	return response{Started: &no, ExitCode: 125, Stderr: message}
}

type revision struct {
	digest     [32]byte
	executable bool
}

type workspace struct {
	root *os.Root
	// Tracked files use their content after initialization as the baseline.
	tracked map[string]revision
	// Preserve dependencies across invocations. A true value records a directory.
	keep map[string]bool
}

func restore(dir string) (*workspace, error) {
	// Interrupted syncs are never reused. Only a completed cleanup promotes
	// the task's dependency tree back to the reserved, root-owned parent.
	if err := os.RemoveAll(dir); err != nil {
		return nil, err
	}
	if err := os.Rename(dir+"-initialized", dir); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	if err := userDirectory(dir); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	return &workspace{root: root, tracked: map[string]revision{}, keep: map[string]bool{}}, nil
}

func (w *workspace) write(input file) error {
	if !toolpath.Allowed(input.Path) {
		return invalid
	}
	if _, duplicate := w.tracked[input.Path]; duplicate {
		return invalid
	}
	data, err := base64.StdEncoding.DecodeString(input.Content)
	if err != nil || base64.StdEncoding.EncodeToString(data) != input.Content {
		return invalid
	}
	for i, r := range input.Path {
		if r != '/' {
			continue
		}
		parent := input.Path[:i]
		if err := w.root.Mkdir(parent, 0755); err == nil {
			if os.Geteuid() == 0 {
				uid, gid := userID()
				if err := w.root.Chown(parent, uid, gid); err != nil {
					return err
				}
			}
		} else if info, statErr := w.root.Lstat(parent); !os.IsExist(err) || statErr != nil || !info.IsDir() {
			return invalid
		}
	}
	mode := os.FileMode(0644)
	if input.Executable {
		mode = 0755
	}
	// A fresh source file takes precedence over a previous initializer's
	// generated file (for example a subsequently edited lock file).
	if info, err := w.root.Lstat(input.Path); err == nil {
		if !info.Mode().IsRegular() || w.root.Remove(input.Path) != nil {
			return invalid
		}
	}
	f, err := w.root.OpenFile(input.Path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, mode)
	if err != nil {
		return err
	}
	defer f.Close()
	if os.Geteuid() == 0 {
		if err := f.Chown(userID()); err != nil {
			return err
		}
	}
	_, err = f.Write(data)
	w.tracked[input.Path] = revision{sha256.Sum256(data), input.Executable}
	return err
}

// No symlink, device, FIFO or hard link may act as the contents of a file.
func (w *workspace) read(path string) ([]byte, revision, error) {
	f, err := w.root.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, revision{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 || info.Size() > maxBytes {
		return nil, revision{}, invalid
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || len(data) > maxBytes {
		return nil, revision{}, invalid
	}
	return data, revision{sha256.Sum256(data), info.Mode()&0111 != 0}, nil
}

func (w *workspace) baseline(initialized bool) error {
	original := w.tracked
	if initialized {
		// A file removed by the initializer is already absent at dispatch.
		// Never report the removal as a change made by the user's command.
		w.tracked = make(map[string]revision, len(original))
	}
	return fs.WalkDir(w.root.FS(), ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || path == "." {
			return err
		}
		if _, ok := original[path]; ok {
			if initialized {
				_, rev, err := w.read(path)
				if err != nil {
					return err
				}
				w.tracked[path] = rev
			}
			return nil
		}
		w.keep[path] = entry.IsDir()
		if entry.IsDir() && (toolpath.IgnoredDirectory(entry.Name()) || !toolpath.Allowed(path)) {
			return fs.SkipDir
		}
		return nil
	})
}

func (w *workspace) collect(result *response, writable bool) error {
	var dirs []string
	size := 0
	err := fs.WalkDir(w.root.FS(), ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || path == "." {
			return err
		}
		old, tracked := w.tracked[path]
		if tracked && !entry.Type().IsRegular() {
			return invalid
		}
		if entry.IsDir() {
			if toolpath.IgnoredDirectory(entry.Name()) || !toolpath.Allowed(path) {
				if !w.keep[path] {
					if err := w.root.RemoveAll(path); err != nil {
						return err
					}
				}
				return fs.SkipDir
			}
			dirs = append(dirs, path)
			return nil
		}
		if wasDirectory, kept := w.keep[path]; kept {
			// A replaced parent would export only the tracked children's
			// deletions. Reject the entire result before it leaves the host.
			if wasDirectory {
				return invalid
			}
			return nil
		}
		if writable && entry.Type().IsRegular() && toolpath.Allowed(path) {
			data, rev, err := w.read(path)
			if err != nil {
				return err
			}
			if !tracked || old != rev {
				size += len(path) + base64.StdEncoding.EncodedLen(len(data))
				if size > maxBytes || len(result.Files) >= maxFiles {
					return invalid
				}
				result.Files = append(result.Files, file{path, base64.StdEncoding.EncodeToString(data), rev.executable})
			}
		}
		delete(w.tracked, path)
		return w.root.Remove(path)
	})
	if err != nil {
		return err
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := w.root.Remove(dirs[i]); err != nil && !errors.Is(err, syscall.ENOTEMPTY) {
			return err
		}
	}
	if writable {
		for path := range w.tracked {
			result.Deleted = append(result.Deleted, path)
		}
		sort.Strings(result.Deleted)
		if !fits(result.Files) || len(result.Files)+len(result.Deleted) > maxFiles {
			return invalid
		}
	}
	return nil
}

func fits(files []file) bool {
	if len(files) > maxFiles {
		return false
	}
	data, err := json.Marshal(files)
	return err == nil && len(data) <= maxBytes
}

func run(ctx context.Context, dir string, req request) (response, error) {
	failure := notStarted("Project workspace synchronization failed")
	if !fits(req.Files) {
		return failure, nil
	}
	w, err := restore(dir)
	if err != nil {
		return failure, nil
	}
	defer w.root.Close()
	for _, input := range req.Files {
		if err := w.write(input); err != nil {
			return failure, nil
		}
	}
	if script(ctx, dir, req.Initialize, false) != nil {
		return notStarted("Project initialization failed"), nil
	}
	if w.baseline(req.Initialize != "") != nil {
		return failure, nil
	}
	cmd, err := command(ctx, dir, req.Argv, false)
	if err != nil {
		return notStarted("Invalid project command"), nil
	}
	var out, errOut limitedBuffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	started, err := execute(cmd)
	if !started {
		return notStarted("Project command unavailable"), nil
	}
	// Once started, a lost response can never be retried as an unused tool.
	var exit *exec.ExitError
	if ctx.Err() != nil || (err != nil && !errors.As(err, &exit)) || out.overflow || errOut.overflow {
		return response{}, invalid
	}
	result := response{ExitCode: cmd.ProcessState.ExitCode(), Stdout: out.data.String(), Stderr: errOut.data.String()}
	if result.ExitCode < 0 || w.collect(&result, req.Writable) != nil || os.Rename(dir, dir+"-initialized") != nil {
		return response{}, invalid
	}
	return result, nil
}
