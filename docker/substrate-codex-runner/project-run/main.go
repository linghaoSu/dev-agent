// project-run forwards only project files and command arguments to the current task.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

const maxBytes = 48 << 20

var environmentName = regexp.MustCompile("^[a-z][a-z0-9_-]{0,31}$")

type file struct {
	Path       string `json:"path"`
	Content    []byte `json:"content"`
	Executable bool   `json:"executable"`
}

type request struct {
	Op       string            `json:"op"`
	Env      string            `json:"env,omitempty"`
	Fallback string            `json:"fallback,omitempty"`
	Use      map[string]string `json:"use,omitempty"`
	Argv     []string          `json:"argv,omitempty"`
	Tool     string            `json:"tool,omitempty"`
	Version  string            `json:"version,omitempty"`
	Source   string            `json:"source,omitempty"`
	Files    *[]file           `json:"files,omitempty"`
	Ticket   string            `json:"ticket,omitempty"`
}

type result struct {
	Stdout   string   `json:"stdout"`
	Stderr   string   `json:"stderr"`
	ExitCode *int     `json:"exitCode"`
	Files    []file   `json:"files"`
	Deleted  []string `json:"deleted"`
	Ticket   string   `json:"ticket"`
	Ready    bool     `json:"ready"`
}

func parse(args []string) (request, error) {
	r := request{Op: "run"}
	if len(args) == 1 && args[0] == "list" {
		return request{Op: "list"}, nil
	}
	flags := flag.NewFlagSet("project-run", flag.ContinueOnError)
	flags.StringVar(&r.Env, "env", "", "confirmed environment name")
	if len(args) > 0 && args[0] == "install" {
		r.Op = "install"
		args = args[1:]
		flags.StringVar(&r.Tool, "tool", "", "installed command")
		flags.StringVar(&r.Version, "version", "", "package version")
		flags.StringVar(&r.Source, "source", "", "package source without credentials")
	} else {
		flags.StringVar(&r.Fallback, "fallback", "", "confirmed compatible alternative")
		r.Use = map[string]string{}
		flags.Func("use", "select a cached COMMAND=VERSION", func(value string) error {
			name, version, _ := strings.Cut(value, "=")
			if name == "" || version == "" {
				return errors.New("expected COMMAND=VERSION")
			}
			r.Use[name] = version
			return nil
		})
	}
	if err := flags.Parse(args); err != nil {
		return r, err
	}
	r.Argv = flags.Args()
	if len(r.Argv) == 0 || (r.Op == "install" && (r.Tool == "" || r.Version == "" || r.Source == "")) {
		return r, errors.New("usage: project-run list | [install --tool CMD --version VERSION --source SOURCE] --env NAME -- COMMAND [ARG...]")
	}
	return r, nil
}

func send(ctx context.Context, socket string, r request) (result, error) {
	var res result
	payload, err := json.Marshal(r)
	if err != nil || len(payload) > maxBytes {
		return res, errors.New("project input exceeds 48 MiB")
	}
	client := &http.Client{
		Timeout:       5 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, "unix", socket)
		}},
	}
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://task/", bytes.NewReader(payload))
	if err != nil {
		return res, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return res, errors.New("project tool channel unavailable, do not replay a write")
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if resp.StatusCode != 200 || err != nil || len(body) > maxBytes || json.Unmarshal(body, &res) != nil ||
		res.ExitCode == nil || *res.ExitCode < 0 || *res.ExitCode > 255 {
		return res, errors.New("project tool result unavailable, do not replay a write")
	}
	return res, nil
}

// Each wait gets a new signed request. Never send the checkout or arguments
// during preparation, and never retry a command after it has been submitted.
func prepare(socket string, r request) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	step := request{Op: "prepare", Env: r.Env, Fallback: r.Fallback, Use: r.Use}
	if r.Fallback == "" && environmentName.MatchString(r.Argv[0]) {
		step.Tool = r.Argv[0]
	}
	for {
		res, err := send(ctx, socket, step)
		if ctx.Err() != nil {
			return "", errors.New("环境准备超时，命令未启动")
		}
		if err != nil {
			return "", errors.New("环境准备中断，命令未启动")
		}
		if *res.ExitCode != 0 && res.Stderr != "" {
			return "", errors.New(strings.TrimPrefix(strings.TrimSpace(res.Stderr), "未验证 "))
		}
		if *res.ExitCode != 0 || res.Ticket == "" || (step.Ticket != "" && step.Ticket != res.Ticket) {
			return "", errors.New("环境准备未确认，命令未启动")
		}
		if res.Ready {
			return res.Ticket, nil
		}
		step = request{Op: "wait", Ticket: res.Ticket}
	}
}

func run(args []string) (int, error) {
	r, err := parse(args)
	if errors.Is(err, flag.ErrHelp) {
		return 0, nil
	}
	if err != nil {
		return 2, err
	}
	socket := os.Getenv("CI_AGENT_PROJECT_TOOL_SOCKET")
	if socket == "" {
		socket = "/run/ci-agent-output/project-tools.sock"
	}
	var dir string
	var root *os.Root
	if r.Op == "run" {
		out, err := exec.Command("git", "rev-parse", "--show-toplevel").Output()
		if err != nil {
			return 125, errors.New("run this command inside the project checkout")
		}
		dir = strings.TrimSuffix(string(out), "\n")
		root, err = os.OpenRoot(dir)
		if err != nil {
			return 125, err
		}
		defer root.Close()
		r.Ticket, err = prepare(socket, r)
		if err != nil {
			return 125, err
		}
		files, err := snapshot(root, dir)
		if err != nil {
			return 125, err
		}
		r.Files = &files
	}
	res, err := send(context.Background(), socket, r)
	if err != nil {
		return 125, err
	}
	fmt.Print(res.Stdout)
	fmt.Fprint(os.Stderr, res.Stderr)
	if r.Op == "run" && len(res.Files)+len(res.Deleted) > 0 {
		if err := apply(root, dir, *r.Files, res); err != nil {
			return 125, err
		}
	}
	return *res.ExitCode, nil
}

func main() {
	code, err := run(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "[project-run] 未验证", err)
	}
	os.Exit(code)
}
