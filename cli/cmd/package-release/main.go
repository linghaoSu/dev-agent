package main

import (
	"archive/tar"
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"
)

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "Usage: package-release <binary> <archive.tar.gz>")
		os.Exit(1)
	}
	if err := packageRelease(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, "Cannot package release:", err)
		os.Exit(1)
	}
}

func packageRelease(binaryPath, outputPath string) error {
	binary, err := os.Open(binaryPath)
	if err != nil {
		return err
	}
	defer binary.Close()
	info, err := binary.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("input must be a regular file")
	}
	output, err := os.CreateTemp(filepath.Dir(outputPath), ".package-release-*")
	if err != nil {
		return err
	}
	defer os.Remove(output.Name())
	defer output.Close()
	compressed := gzip.NewWriter(output)
	compressed.Header.OS = 255
	archive := tar.NewWriter(compressed)
	header := &tar.Header{
		Name: "ci-agent", Mode: 0755, Size: info.Size(), Typeflag: tar.TypeReg,
		Uid: 0, Gid: 0, ModTime: time.Unix(0, 0).UTC(), Format: tar.FormatUSTAR,
	}
	if err := archive.WriteHeader(header); err != nil {
		return err
	}
	if _, err := io.Copy(archive, binary); err != nil {
		return err
	}
	if err := archive.Close(); err != nil {
		return err
	}
	if err := compressed.Close(); err != nil {
		return err
	}
	if err := output.Chmod(0644); err != nil {
		return err
	}
	if err := output.Close(); err != nil {
		return err
	}
	return os.Rename(output.Name(), outputPath)
}
