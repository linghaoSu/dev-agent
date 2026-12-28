package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/linghaoSu/dev-agent/substrate-codex-runner/supervisor"
)

const tokenFile = "/run/ci-agent-control/token"

var (
	runPattern   = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	shaPattern   = regexp.MustCompile(`^([a-f0-9]{40}|[a-f0-9]{64})$`)
	tokenPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

func controlToken() string {
	file, err := os.Open(tokenFile)
	if err != nil {
		return ""
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0400 || info.Sys().(*syscall.Stat_t).Uid != 0 {
		return ""
	}
	data, err := io.ReadAll(io.LimitReader(file, 66))
	token := strings.TrimSuffix(string(data), "\n")
	if err != nil || !tokenPattern.MatchString(token) {
		return ""
	}
	return token
}

func handler(r *supervisor.Runner) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		token := controlToken()
		if token == "" {
			http.Error(w, "Runner is waiting for its control credential", http.StatusServiceUnavailable)
			return
		}
		if req.Method == http.MethodGet && req.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if subtle.ConstantTimeCompare([]byte(req.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			http.Error(w, "Unauthenticated", http.StatusUnauthorized)
			return
		}
		id := strings.TrimPrefix(req.URL.Path, "/runs/")
		if id == req.URL.Path || !runPattern.MatchString(id) {
			http.NotFound(w, req)
			return
		}
		var answer supervisor.Receipt
		status := http.StatusOK
		var found bool
		switch req.Method {
		case http.MethodPut:
			var input supervisor.StartRequest
			decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 13<<20))
			decoder.DisallowUnknownFields()
			if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF || input.Prompt == "" || !shaPattern.MatchString(input.TargetSHA) {
				http.Error(w, "Invalid run input", http.StatusBadRequest)
				return
			}
			var outcome supervisor.StartStatus
			answer, outcome = r.Start(id, input)
			status = startHTTPStatus(outcome)
		case http.MethodGet:
			answer, found = r.Lookup(id)
			if !found {
				status = http.StatusNotFound
			}
		case http.MethodDelete:
			answer, found = r.Cancel(id)
			status = http.StatusAccepted
			if !found {
				status = http.StatusNotFound
			}
		default:
			status = http.StatusMethodNotAllowed
		}
		if status >= 400 {
			http.Error(w, http.StatusText(status), status)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(answer)
	}
}

func startHTTPStatus(status supervisor.StartStatus) int {
	switch status {
	case supervisor.Started:
		return http.StatusAccepted
	case supervisor.AlreadyStarted:
		return http.StatusOK
	case supervisor.Conflict:
		return http.StatusConflict
	case supervisor.InvalidHead:
		return http.StatusUnprocessableEntity
	case supervisor.BrowserPending:
		return http.StatusTooEarly
	case supervisor.Closed:
		return http.StatusServiceUnavailable
	default:
		return http.StatusInternalServerError
	}
}

func runner() (*supervisor.Runner, error) {
	const workdir, output = "/workspace", "/run/ci-agent-output"
	if len(os.Args) == 2 && os.Args[1] == "claude-review" {
		return supervisor.NewClaudeReview(workdir, output, os.Getenv("CI_AGENT_CLAUDE_GATEWAY_ORIGIN"),
			os.Getenv("CI_AGENT_CLAUDE_MODEL"), os.Getenv("CI_AGENT_CLAUDE_EFFORT"))
	}
	if len(os.Args) != 1 {
		return nil, errors.New("unsupported coding agent")
	}
	r := supervisor.New(workdir, output, "/usr/local/bin/codex")
	switch os.Getenv("CI_AGENT_CODEX_PROJECT_REFERENCE") {
	case "":
	case "1":
		r.UseProjectReference()
	default:
		return nil, errors.New("invalid Runner project reference configuration")
	}
	return r, r.ConfigureModelGateway(os.Getenv("CI_AGENT_CODEX_GATEWAY_ORIGIN"),
		os.Getenv("CI_AGENT_CODEX_MODEL"), os.Getenv("CI_AGENT_CODEX_EFFORT"))
}

func main() {
	r, err := runner()
	if err != nil {
		log.Fatal("invalid Runner agent configuration")
	}
	if err := r.ConfigureBrowser(os.Getenv("CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE")); err != nil {
		log.Fatal("invalid Runner browser configuration")
	}
	if err := r.Prepare(); err != nil {
		log.Fatal("could not prepare Runner output")
	}
	server := &http.Server{Addr: "127.0.0.1:8091", Handler: handler(r), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	go func() {
		if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Fatal("Runner listener failed")
		}
	}()
	<-ctx.Done()
	deadline, stop := context.WithTimeout(context.Background(), 8*time.Second)
	defer stop()
	if err := r.Close(deadline); err != nil {
		log.Print("Runner stopped before result was confirmed")
	}
	_ = server.Close()
}
