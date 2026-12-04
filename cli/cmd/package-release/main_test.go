package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestReproducibleArchiveIgnoresFilesystemMetadata(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "binary")
	content := []byte("same binary bytes\n")
	if err := os.WriteFile(binary, content, 0700); err != nil {
		t.Fatal(err)
	}
	first := filepath.Join(dir, "first.tar.gz")
	second := filepath.Join(dir, "second.tar.gz")
	if err := packageRelease(binary, first); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(binary, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(binary, time.Unix(1720000000, 0), time.Unix(1750000000, 0)); err != nil {
		t.Fatal(err)
	}
	if err := packageRelease(binary, second); err != nil {
		t.Fatal(err)
	}
	firstBytes, err := os.ReadFile(first)
	if err != nil {
		t.Fatal(err)
	}
	secondBytes, err := os.ReadFile(second)
	if err != nil || sha256.Sum256(firstBytes) != sha256.Sum256(secondBytes) {
		t.Fatal("release hash changed with source filesystem metadata")
	}
	compressed, err := gzip.NewReader(bytes.NewReader(firstBytes))
	if err != nil {
		t.Fatal(err)
	}
	defer compressed.Close()
	if !compressed.ModTime.IsZero() || compressed.Name != "" || compressed.Comment != "" || compressed.OS != 255 {
		t.Fatal("gzip metadata is not deterministic")
	}
	archive := tar.NewReader(compressed)
	header, err := archive.Next()
	if err != nil || header.Name != "ci-agent" || header.Typeflag != tar.TypeReg || header.Mode != 0755 || header.Uid != 0 || header.Gid != 0 || !header.ModTime.Equal(time.Unix(0, 0)) || header.Uname != "" || header.Gname != "" || header.Format != tar.FormatUSTAR {
		t.Fatalf("invalid fixed tar header: %#v err=%v", header, err)
	}
	actual, err := io.ReadAll(archive)
	if err != nil || !bytes.Equal(actual, content) {
		t.Fatal("packaged binary bytes changed")
	}
	if _, err := archive.Next(); err != io.EOF {
		t.Fatal("archive contains additional members")
	}
}
