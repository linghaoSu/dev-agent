package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

var errControlLocalBusy = errors.New("local task control connection is already in use")

// These files are local recovery metadata, never an authorization cache. The
// store opens lazily, only after actual input; read-only attach never opens it.
type controlLocalStore struct {
	directory, scope string
}

type controlLocalPending struct {
	OpID        string `json:"opId"`
	Kind        string `json:"kind"`
	Epoch       int    `json:"epoch"`
	PayloadHash string `json:"payloadHash"`
}

type controlLocalState struct {
	Version      int                  `json:"version"`
	ConnectionID string               `json:"connectionId"`
	Pending      *controlLocalPending `json:"pending,omitempty"`
}

type controlLocalSession struct {
	root  *os.Root
	lock  *os.File
	name  string
	state controlLocalState
}

func newControlLocalStore(server *url.URL, taskID, directory string) *controlLocalStore {
	if server == nil || !validIdentifier(taskID) {
		return &controlLocalStore{}
	}
	u := *server
	u.Scheme = strings.ToLower(u.Scheme)
	host, port := strings.ToLower(u.Hostname()), u.Port()
	if u.Scheme == "http" && port == "80" || u.Scheme == "https" && port == "443" {
		port = ""
	}
	if port != "" {
		u.Host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		u.Host = "[" + host + "]"
	} else {
		u.Host = host
	}
	u.Path = strings.TrimRight(u.Path, "/")
	if _, err := newAPIClient(u.String()); err != nil {
		return &controlLocalStore{}
	}
	scope, _ := json.Marshal(struct{ Server, TaskID string }{u.String(), taskID})
	hash := sha256.Sum256(scope)
	return &controlLocalStore{directory: directory, scope: hex.EncodeToString(hash[:])}
}

func (s *controlLocalStore) open(existingOnly bool) (*controlLocalSession, error) {
	if !validControlID(s.scope) {
		return nil, errors.New("local control recovery configuration unavailable")
	}
	directory := s.directory
	if directory == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			return nil, errors.New("local control recovery configuration unavailable")
		}
		directory = filepath.Join(base, "ci-agent", "control")
	}
	if !filepath.IsAbs(directory) || filepath.Clean(directory) != directory {
		return nil, errors.New("unsafe local control recovery directory")
	}
	// Read-only /return without a scope does not create directories or a lock.
	if existingOnly {
		if _, err := os.Lstat(filepath.Join(directory, s.scope+".json")); errors.Is(err, os.ErrNotExist) {
			if err := checkControlAncestors(directory, true); err != nil {
				return nil, err
			}
			return nil, nil
		}
	}
	if err := ensureControlDirectory(directory); err != nil {
		return nil, err
	}
	info, err := os.Lstat(directory)
	if err != nil || !privateControlFile(info, true) {
		return nil, errors.New("unsafe local control recovery directory")
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, errors.New("cannot open local control recovery directory")
	}
	fail := func() { root.Close() }
	pinned, err := root.Stat(".")
	if err != nil || !os.SameFile(info, pinned) || checkControlAncestors(directory, false) != nil {
		fail()
		return nil, errors.New("local control recovery directory changed")
	}
	lock, err := root.OpenFile(s.scope+".lock", os.O_RDWR|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	createdLock := err == nil
	if errors.Is(err, os.ErrExist) {
		lock, err = root.OpenFile(s.scope+".lock", os.O_RDWR|syscall.O_NOFOLLOW, 0)
	}
	if err != nil {
		fail()
		return nil, errors.New("unsafe local control recovery lock")
	}
	lockInfo, statErr := lock.Stat()
	pathInfo, pathErr := root.Lstat(s.scope + ".lock")
	if statErr != nil || pathErr != nil || !privateControlFile(lockInfo, false) || !privateControlFile(pathInfo, false) || !os.SameFile(lockInfo, pathInfo) {
		lock.Close()
		fail()
		return nil, errors.New("unsafe local control recovery lock")
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		fail()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, errControlLocalBusy
		}
		return nil, errors.New("cannot lock local control recovery state")
	}
	local := &controlLocalSession{root: root, lock: lock, name: s.scope + ".json", state: controlLocalState{Version: 1}}
	if err := local.load(); err != nil {
		local.close()
		return nil, err
	}
	if !createdLock && local.state.ConnectionID == "" {
		local.close()
		return nil, errors.New("local control recovery identity is missing; connection was not replaced")
	}
	if existingOnly && local.state.ConnectionID == "" {
		local.close()
		return nil, nil
	}
	return local, nil
}

func checkControlAncestors(directory string, missingOK bool) error {
	for current := directory; ; current = filepath.Dir(current) {
		info, err := os.Lstat(current)
		if err != nil {
			if !missingOK || !errors.Is(err, os.ErrNotExist) {
				return errors.New("unsafe local control recovery directory")
			}
		} else if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return errors.New("unsafe local control recovery directory")
		}
		if parent := filepath.Dir(current); parent == current {
			return nil
		}
	}
}

func ensureControlDirectory(directory string) error {
	if err := checkControlAncestors(directory, true); err != nil {
		return err
	}
	var missing []string
	for current := directory; ; current = filepath.Dir(current) {
		_, err := os.Lstat(current)
		if err == nil {
			break
		}
		if !errors.Is(err, os.ErrNotExist) {
			return errors.New("unsafe local control recovery directory")
		}
		missing = append(missing, current)
	}
	for i := len(missing) - 1; i >= 0; i-- {
		if err := os.Mkdir(missing[i], 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return errors.New("cannot create private local control recovery directory")
		}
		info, err := os.Lstat(missing[i])
		if err != nil || !privateControlFile(info, true) {
			return errors.New("unsafe local control recovery directory")
		}
		parent, err := os.Open(filepath.Dir(missing[i]))
		if err != nil {
			return errors.New("cannot persist local control recovery directory")
		}
		err = parent.Sync()
		parent.Close()
		if err != nil {
			return errors.New("cannot persist local control recovery directory")
		}
	}
	return checkControlAncestors(directory, false)
}

func privateControlFile(info os.FileInfo, directory bool) bool {
	if info == nil || info.Mode()&(os.ModeSymlink|os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Geteuid()) {
		return false
	}
	if directory {
		return info.IsDir() && info.Mode().Perm() == 0o700
	}
	return info.Mode().IsRegular() && info.Mode().Perm() == 0o600 && stat.Nlink == 1
}

func (s *controlLocalSession) load() error {
	info, err := s.root.Lstat(s.name)
	if errors.Is(err, os.ErrNotExist) {
		if s.state.ConnectionID != "" {
			return errors.New("local control recovery state changed")
		}
		return nil
	}
	if err != nil || !privateControlFile(info, false) || info.Size() > 4096 {
		return errors.New("unsafe local control recovery state")
	}
	file, err := s.root.OpenFile(s.name, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return errors.New("cannot read local control recovery state")
	}
	defer file.Close()
	actual, err := file.Stat()
	if err != nil || !privateControlFile(actual, false) || !os.SameFile(info, actual) {
		return errors.New("local control recovery state changed")
	}
	data, err := io.ReadAll(io.LimitReader(file, 4097))
	if err != nil || len(data) > 4096 {
		return errors.New("cannot read local control recovery state")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var state controlLocalState
	if decoder.Decode(&state) != nil || decoder.Decode(new(any)) != io.EOF || !validControlLocalState(state) {
		return errors.New("invalid local control recovery state")
	}
	// This private format has one canonical representation. Reject duplicate
	// keys and explicit null/extra fields rather than accepting ambiguous state.
	canonical, _ := json.Marshal(state)
	var compact bytes.Buffer
	if json.Compact(&compact, data) != nil || !bytes.Equal(compact.Bytes(), canonical) {
		return errors.New("invalid local control recovery state")
	}
	s.state = state
	return nil
}

func validControlLocalState(state controlLocalState) bool {
	if state.Version != 1 || !validControlID(state.ConnectionID) {
		return false
	}
	p := state.Pending
	return p == nil || validControlID(p.OpID) && p.OpID != state.ConnectionID && validControlID(p.PayloadHash) && validControlEpoch(p.Epoch) && (p.Kind == "takeover" && p.Epoch > 0 || p.Kind == "input" || p.Kind == "return")
}

func (s *controlLocalSession) save(state controlLocalState) error {
	if !validControlLocalState(state) {
		return errors.New("invalid local control recovery metadata")
	}
	rootInfo, rootErr := s.root.Stat(".")
	pathInfo, pathErr := os.Lstat(s.root.Name())
	if rootErr != nil || pathErr != nil || !privateControlFile(rootInfo, true) || !privateControlFile(pathInfo, true) || !os.SameFile(rootInfo, pathInfo) || checkControlAncestors(s.root.Name(), false) != nil {
		return errors.New("unsafe local control recovery directory")
	}
	previous, _ := json.Marshal(s.state)
	if err := s.load(); err != nil {
		return err
	}
	actual, _ := json.Marshal(s.state)
	if !bytes.Equal(previous, actual) {
		return errors.New("local control recovery state changed")
	}
	data, _ := json.Marshal(state)
	id, err := randomControlID()
	if err != nil {
		return errors.New("cannot persist local control recovery state")
	}
	tmp := s.name + "." + id + ".tmp"
	file, err := s.root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return errors.New("cannot persist local control recovery state")
	}
	defer s.root.Remove(tmp)
	if _, err = file.Write(append(data, '\n')); err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = s.root.Rename(tmp, s.name)
	}
	if err == nil {
		var directory *os.File
		directory, err = s.root.Open(".")
		if err == nil {
			err = directory.Sync()
			directory.Close()
		}
	}
	if err != nil {
		return errors.New("cannot persist local control recovery state")
	}
	s.state = state
	return nil
}

func (s *controlLocalSession) close() {
	if s != nil {
		syscall.Flock(int(s.lock.Fd()), syscall.LOCK_UN)
		s.lock.Close()
		s.root.Close()
	}
}

func validControlID(value string) bool {
	return len(value) == 64 && strings.IndexFunc(value, func(r rune) bool { return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') }) == -1
}
