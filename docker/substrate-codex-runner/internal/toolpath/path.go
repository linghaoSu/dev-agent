// Package toolpath defines the source paths shared by project-run and its host.
package toolpath

import (
	"io/fs"
	"strings"
)

func Allowed(name string) bool {
	if !fs.ValidPath(name) || name == "." || len(name) > 4096 || strings.ContainsRune(name, '\\') ||
		strings.IndexFunc(name, func(r rune) bool { return r < 32 }) >= 0 {
		return false
	}
	parts := strings.Split(name, "/")
	for i, part := range parts {
		part = strings.ToLower(part)
		if i < len(parts)-1 && IgnoredDirectory(part) {
			return false
		}
		switch part {
		case ".git", ".ci-agent", ".codex", ".ssh", ".docker", ".netrc", ".npmrc", ".env":
			return false
		}
		if strings.HasPrefix(part, ".env.") && !strings.HasSuffix(part, ".example") &&
			!strings.HasSuffix(part, ".sample") && !strings.HasSuffix(part, ".template") {
			return false
		}
	}
	return true
}

func IgnoredDirectory(name string) bool {
	switch strings.ToLower(name) {
	case "node_modules", ".venv", "venv", "__pycache__", ".gradle", ".cache", ".tox", ".pytest_cache", ".mypy_cache", ".tmp", "tmp", "vendor":
		return true
	}
	return false
}
