package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"
)

var version = "0.1.0"

const help = `ci-agent — watch and connect to an existing task

Usage:
  ci-agent attach <task-id> --server <http(s)://server> [--no-browser] [--once] [--raw]
  ci-agent attach <task-id> --token-file <file> --server <http(s)://server>
  CI_AGENT_SESSION_TOKEN=<session-token> ci-agent attach <task-id> --url <ws(s)://session-url>
  ci-agent connect <task-id> --server <http(s)://server> [--no-browser] [--raw]
  ci-agent remote add <name> <http(s)://server>
  ci-agent remote use <name>
  ci-agent remote list
  ci-agent siwc authorize --host-id <urn:uuid:...> --output <new-file>
  ci-agent --version
  ci-agent --licenses

OAuth deployments ask you to approve a browser code using your GitLab account.
Attach without --token only watches output and never reads keyboard input.
Attach with a Session token connects to an existing writable Session after its
Ready confirmation. Ctrl-] detaches from that terminal without stopping its process.
Pass the token through CI_AGENT_SESSION_TOKEN (attach only) or --token-file;
--token <session-token> still works but is not recommended: it leaves the token
in process listings and shell history.
Connect watches output and requests independent control authorization after your
first nonblank input. Without input, the original task continues automatically.
Use /return to return control to the original task; /detach only disconnects.
Ctrl-C disconnects without stopping the task or changing its control mode.
--once reads one log page after authorization, then disconnects.
Output is summarized for reading: commands, assistant text and control mode
changes. --raw prints the original log lines unchanged, for troubleshooting.
Save a remote to omit --server. --remote <name> selects another saved remote;
an explicit --server always takes precedence. Remotes store URLs, never grants.
`

type options struct {
	taskID     string
	server     string
	noBrowser  bool
	once       bool
	connect    bool
	token      string
	sessionURL string
	raw        bool
}

type application struct {
	out     io.Writer
	errOut  io.Writer
	color   bool
	client  *apiClient
	now     func() time.Time
	wait    func(context.Context, time.Duration) error
	browser func(context.Context, string) error
	// Open only for connect, after watch authorization. The application owns
	// this reader; closing it never changes the remote task's control mode.
	input            func() (io.ReadCloser, error)
	controlDirectory string
	configPath       string
	prepareTerminal  func(io.ReadCloser) (func() error, error)
	sessionSize      func(io.ReadCloser) (int, int, error)
	getenv           func(string) string
}

const sessionTokenEnvironment = "CI_AGENT_SESSION_TOKEN"

// sessionToken picks the Session token for attach: --token-file, then the
// deprecated --token, then CI_AGENT_SESSION_TOKEN. The environment only applies
// to a plain attach (not connect, --once or --raw), so a token exported for one
// Session never turns a later watch-only command into a Session. Errors never
// contain the token or the file contents.
func (a *application) sessionToken(opts options, tokenFile string) (string, error) {
	if tokenFile != "" && opts.token != "" {
		return "", errors.New("use only one of --token-file and --token")
	}
	if tokenFile != "" {
		file, err := os.Open(tokenFile)
		if err != nil {
			return "", errors.New("cannot read --token-file")
		}
		defer file.Close()
		data, err := io.ReadAll(io.LimitReader(file, 4097))
		token := strings.TrimRight(string(data), " \t\r\n")
		if err != nil || len(data) > 4096 || !validSecret(token) {
			return "", errors.New("--token-file must contain one valid Session token")
		}
		return token, nil
	}
	if opts.token != "" {
		fmt.Fprintln(a.errOut, "ci-agent: --token leaves the Session token in process listings and shell history; prefer "+sessionTokenEnvironment+" or --token-file.")
		return opts.token, nil
	}
	getenv := a.getenv
	if getenv == nil {
		getenv = os.Getenv
	}
	if token := getenv(sessionTokenEnvironment); token != "" && !opts.connect && !opts.once && !opts.raw {
		if !validSecret(token) {
			return "", errors.New("invalid " + sessionTokenEnvironment)
		}
		return token, nil
	}
	return "", nil
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	app := application{
		out: os.Stdout, errOut: os.Stderr, color: outputColor(os.Stdout, os.Getenv), now: time.Now,
		wait: waitFor, browser: openBrowser,
		input: openStdinCopy,
	}
	if err := app.run(ctx, os.Args[1:]); err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, "ci-agent:", err)
		os.Exit(1)
	}
}

func (a *application) run(ctx context.Context, args []string) error {
	if len(args) == 1 && args[0] == "--licenses" {
		_, err := io.WriteString(a.out, thirdPartyLicenses)
		return err
	}
	if len(args) == 1 && (args[0] == "--version" || args[0] == "version") {
		_, err := fmt.Fprintln(a.out, "ci-agent "+version)
		return err
	}
	if len(args) == 0 || (len(args) == 1 && (args[0] == "--help" || args[0] == "help" || args[0] == "-h")) {
		_, err := io.WriteString(a.out, help)
		return err
	}
	if args[0] == "remote" {
		return a.remote(args[1:])
	}
	if args[0] == "siwc" {
		browser := a.browser
		if browser == nil {
			browser = openBrowser
		}
		return authorizeSIWC(ctx, args[1:], browser, a.out)
	}
	if len(args) < 2 || (args[0] != "attach" && args[0] != "connect") {
		return fmt.Errorf("expected attach or connect <task-id> --server <URL>; use --help")
	}
	opts := options{taskID: args[1], connect: args[0] == "connect"}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&opts.server, "server", "", "server base URL")
	flags.StringVar(&opts.token, "token", "", "existing Session attach token (not recommended)")
	tokenFile := flags.String("token-file", "", "file holding an existing Session attach token")
	flags.StringVar(&opts.sessionURL, "url", "", "existing Session WebSocket URL")
	remoteName := flags.String("remote", "", "saved remote name")
	flags.BoolVar(&opts.noBrowser, "no-browser", false, "open the browser manually")
	flags.BoolVar(&opts.once, "once", false, "read one authorized log page")
	flags.BoolVar(&opts.raw, "raw", false, "print original log lines")
	if err := flags.Parse(args[2:]); err != nil || flags.NArg() != 0 || opts.connect && opts.once {
		return fmt.Errorf("invalid %s arguments; use --help", args[0])
	}
	if !validIdentifier(opts.taskID) {
		return fmt.Errorf("invalid task id")
	}
	if *tokenFile != "" && (opts.connect || opts.once || opts.raw) {
		return fmt.Errorf("Session --token-file is only valid with attach and one --server or --url")
	}
	token, err := a.sessionToken(opts, *tokenFile)
	if err != nil {
		return err
	}
	opts.token = token
	if opts.connect && (opts.token != "" || opts.sessionURL != "") || (opts.once || opts.raw) && opts.token != "" || opts.sessionURL != "" && opts.token == "" || opts.sessionURL != "" && opts.server != "" {
		return fmt.Errorf("Session --token is only valid with attach and one --server or --url")
	}
	if opts.server == "" && opts.sessionURL == "" {
		var err error
		opts.server, err = a.remoteURL(*remoteName)
		if err != nil {
			return err
		}
	}
	if opts.token != "" {
		return a.attachSession(ctx, opts)
	}
	client, err := newAPIClient(opts.server)
	if err != nil {
		return err
	}
	if a.client == nil {
		a.client = client
	} else {
		// A test can provide a transport, while URL validation remains mandatory.
		a.client.base = client.base
	}
	if a.now == nil {
		a.now = time.Now
	}
	if a.wait == nil {
		a.wait = waitFor
	}
	if a.browser == nil {
		a.browser = openBrowser
	}
	// The existing Compose deployment can expose read-only logs without OAuth.
	// Probe that exact route first; only a 401 initiates browser pairing.
	var initial watchPage
	for attempt := 0; ; attempt++ {
		err = a.client.request(ctx, http.MethodGet, "/api/tasks/"+opts.taskID+"/watch", "", nil, url.Values{"after": {"0"}, "limit": {"100"}}, &initial)
		if err == nil {
			if _, err := validatePage(initial, "0"); err != nil {
				return err
			}
			return a.connected(ctx, opts, watchGrant{}, initial)
		}
		var failure *apiError
		if errors.As(err, &failure) && failure.status == http.StatusUnauthorized {
			break
		}
		if !errors.As(err, &failure) || !failure.temporary || attempt >= 4 {
			return fmt.Errorf("watch unavailable: %w", err)
		}
		fmt.Fprintln(a.errOut, "Output temporarily unavailable; retrying this read-only page.")
		if err := a.wait(ctx, time.Duration(attempt+1)*time.Second); err != nil {
			return err
		}
	}
	grant, err := a.pair(ctx, opts)
	if err != nil {
		return err
	}
	return a.connected(ctx, opts, grant)
}

func openStdinCopy() (io.ReadCloser, error) {
	fd, err := syscall.Dup(int(os.Stdin.Fd()))
	if err != nil {
		return nil, errors.New("cannot open command input; watching continues")
	}
	return os.NewFile(uintptr(fd), "ci-agent-input"), nil
}

func waitFor(ctx context.Context, duration time.Duration) error {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func openBrowser(ctx context.Context, url string) error {
	command := "xdg-open"
	if runtime.GOOS == "darwin" {
		command = "open"
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, command, url)
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	return cmd.Run()
}

func validIdentifier(value string) bool {
	if len(value) == 0 || len(value) > 128 {
		return false
	}
	return strings.IndexFunc(value, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_')
	}) == -1
}
