package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

type packet struct {
	ActorUID     string `json:"actorUid"`
	Marker       string `json:"marker"`
	ParentMarker string `json:"parentMarker,omitempty"`
	Script       string `json:"script"`
	verification
	request
}

type warmup struct {
	marker string
	before int64
	done   chan error
	cancel context.CancelFunc
}

// The mTLS router reaches a single, uniquely allocated Actor. Its first
// controller binds the ephemeral capability before running any project code.
type controller struct {
	uid        string
	markerFile string
	lock       sync.Mutex
	capability string
	warmed     bool
	warming    *warmup
	verified   bool
}

func (c *controller) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	const prefix = "/ci-agent/project-tool/"
	auth := r.Header.Get("Authorization")
	if r.Method != "POST" || !strings.HasPrefix(r.URL.Path, prefix) || !strings.HasPrefix(auth, "Bearer ") || len(auth) != 50 || !c.lock.TryLock() {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	defer c.lock.Unlock()
	op := strings.TrimPrefix(r.URL.Path, prefix)
	var p packet
	if (c.capability == "" && op != "ready") ||
		(c.capability != "" && subtle.ConstantTimeCompare([]byte(auth), []byte(c.capability)) != 1) ||
		decode(r.Body, &p) != nil || c.uid == "" || c.uid != p.ActorUID {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	c.capability = auth
	result, err := c.call(r.Context(), op, p)
	if err != nil {
		w.WriteHeader(http.StatusUnprocessableEntity)
		return
	}
	w.Header().Set("x-ci-agent-actor-uid", c.uid)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(result)
}

func freeBytes() int64 {
	var fs syscall.Statfs_t
	if syscall.Statfs("/", &fs) != nil {
		return 0
	}
	return int64(fs.Bfree) * fs.Bsize
}

// Consume the proof before any project verification or execution. A later
// snapshot of a workspace Actor can never masquerade as a clean parent.
func (c *controller) consumeMarker(expected string) error {
	if len(expected) != 64 {
		return invalid
	}
	f, err := os.OpenFile(c.markerFile, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 65))
	if err != nil || string(data) != expected {
		return invalid
	}
	return os.Remove(c.markerFile)
}

func (c *controller) call(ctx context.Context, op string, p packet) (any, error) {
	switch op {
	case "ready":
		return struct{}{}, nil
	case "warm":
		if c.warmed || c.verified || len(p.Marker) != 64 {
			return nil, invalid
		}
		c.warmed = true
		if p.ParentMarker != "" {
			if p.ParentMarker == p.Marker || c.consumeMarker(p.ParentMarker) != nil {
				return nil, invalid
			}
		} else if _, err := os.Lstat(c.markerFile); !os.IsNotExist(err) {
			return nil, invalid
		}
		// The router limits each response to five minutes. Run the script once
		// across polls, with the same upper bound even if the caller disappears.
		budget, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Minute)
		job := &warmup{marker: p.Marker, before: freeBytes(), done: make(chan error, 1), cancel: cancel}
		c.warming = job
		go func() {
			defer cancel()
			job.done <- script(budget, "/", p.Script, true)
		}()
		fallthrough
	case "warm-wait":
		job := c.warming
		if job == nil {
			return nil, invalid
		}
		select {
		case <-ctx.Done():
			job.cancel()
			<-job.done
			c.warming = nil
			return nil, ctx.Err()
		case <-time.After(45 * time.Second):
			return map[string]bool{"pending": true}, nil
		case err := <-job.done:
			c.warming = nil
			if err != nil {
				return nil, err
			}
		}
		// This proof lives outside volumes. An unnoticed cold fallback or
		// a VOLUME restore cannot satisfy it, even for an empty warmup.
		f, err := os.OpenFile(c.markerFile, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0600)
		if err != nil {
			return nil, err
		}
		_, err = f.WriteString(job.marker)
		closeErr := f.Close()
		return map[string]int64{"bytes": max(1, job.before-freeBytes())}, errors.Join(err, closeErr)
	case "verify":
		if c.warming != nil || c.verified || c.consumeMarker(p.Marker) != nil {
			return nil, invalid
		}
		proof, err := verify(ctx, p.verification)
		c.verified = err == nil
		return proof, err
	case "run":
		if c.verified {
			return run(ctx, work, p.request)
		}
	}
	return nil, invalid
}

func serve(ctx context.Context) error {
	raw, err := os.ReadFile("/run/ci-agent-trust/actor-uid")
	if err != nil {
		return err
	}
	server := &http.Server{
		Addr:              "0.0.0.0:80",
		Handler:           &controller{uid: strings.TrimSpace(string(raw)), markerFile: "/.dev-agent-rootfs"},
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       2 * time.Minute,
		IdleTimeout:       time.Minute,
		MaxHeaderBytes:    16 << 10,
	}
	go func() {
		<-ctx.Done()
		_ = server.Close()
	}()
	err = server.ListenAndServe()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
