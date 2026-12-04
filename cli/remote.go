package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
)

// Configuration contains addresses only. Browser grants remain in memory.
type remoteConfig struct {
	Version int               `json:"version"`
	Current string            `json:"current"`
	Remotes map[string]string `json:"remotes"`
}

func (a *application) remoteConfigPath() (string, error) {
	if a.configPath != "" {
		return a.configPath, nil
	}
	if path := os.Getenv("CI_AGENT_CONFIG"); path != "" {
		return path, nil
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return "", errors.New("cannot locate remote configuration directory")
	}
	return filepath.Join(base, "ci-agent", "remotes.json"), nil
}

func readRemoteConfig(path string) (remoteConfig, error) {
	config := remoteConfig{Version: 1, Remotes: map[string]string{}}
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return config, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > 65536 {
		return config, errors.New("cannot read remote configuration: expected a regular file of at most 64 KiB")
	}
	file, err := os.Open(path)
	if err != nil {
		return config, errors.New("cannot open remote configuration")
	}
	defer file.Close()
	decoder := json.NewDecoder(io.LimitReader(file, 65537))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&config) != nil || decoder.Decode(new(any)) != io.EOF || config.Version != 1 || config.Remotes == nil || len(config.Remotes) > 100 {
		return config, errors.New("invalid remote configuration")
	}
	for name, address := range config.Remotes {
		if !validRemoteName(name) {
			return config, errors.New("invalid remote configuration")
		}
		if _, err := newAPIClient(address); err != nil {
			return config, errors.New("invalid remote address in configuration")
		}
	}
	if config.Current != "" && config.Remotes[config.Current] == "" {
		return config, errors.New("invalid current remote in configuration")
	}
	return config, nil
}

func writeRemoteConfig(path string, config remoteConfig) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return errors.New("cannot create remote configuration directory")
	}
	body, err := json.MarshalIndent(config, "", "  ")
	if err != nil || len(body) > 65536 {
		return errors.New("remote configuration is too large")
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".remotes-*")
	if err != nil {
		return errors.New("cannot create remote configuration")
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if file.Chmod(0600) != nil {
		return errors.New("cannot protect remote configuration")
	}
	if _, err := file.Write(append(body, '\n')); err != nil {
		return errors.New("cannot save remote configuration")
	}
	if file.Sync() != nil || file.Close() != nil || os.Rename(file.Name(), path) != nil {
		return errors.New("cannot replace remote configuration")
	}
	return nil
}

func validRemoteName(name string) bool { return len(name) <= 64 && validIdentifier(name) }

func (a *application) remote(args []string) error {
	if len(args) == 0 || !((args[0] == "list" && len(args) == 1) || (args[0] == "use" && len(args) == 2) || (args[0] == "add" && len(args) == 3)) {
		return errors.New("use remote add <name> <URL>, remote use <name>, or remote list")
	}
	path, err := a.remoteConfigPath()
	if err != nil {
		return err
	}
	config, err := readRemoteConfig(path)
	if err != nil {
		return err
	}
	if args[0] == "list" {
		names := make([]string, 0, len(config.Remotes))
		for name := range config.Remotes {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			marker := " "
			if config.Current == name {
				marker = "*"
			}
			if _, err := fmt.Fprintf(a.out, "%s %s %s\n", marker, name, config.Remotes[name]); err != nil {
				return err
			}
		}
		return nil
	}
	name := args[1]
	if !validRemoteName(name) {
		return errors.New("invalid remote name")
	}
	if args[0] == "add" {
		client, err := newAPIClient(args[2])
		if err != nil {
			return err
		}
		if len(config.Remotes) >= 100 && config.Remotes[name] == "" {
			return errors.New("at most 100 remotes can be saved")
		}
		config.Remotes[name] = client.base.String()
		if config.Current == "" {
			config.Current = name
		}
	} else {
		if config.Remotes[name] == "" {
			return errors.New("remote is not configured")
		}
		config.Current = name
	}
	if err := writeRemoteConfig(path, config); err != nil {
		return err
	}
	_, err = fmt.Fprintf(a.out, "Saved remote %s.\n", name)
	return err
}

func (a *application) remoteURL(name string) (string, error) {
	path, err := a.remoteConfigPath()
	if err != nil {
		return "", err
	}
	config, err := readRemoteConfig(path)
	if err != nil {
		return "", err
	}
	if name == "" {
		name = config.Current
	}
	if !validRemoteName(name) || config.Remotes[name] == "" {
		return "", errors.New("provide --server <URL> or configure a remote with remote add and remote use")
	}
	return config.Remotes[name], nil
}
