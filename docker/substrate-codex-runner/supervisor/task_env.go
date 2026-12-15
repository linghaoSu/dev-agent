package supervisor

import (
	"encoding/json"
	"os/exec"
	"regexp"
	"sort"
	"strings"
)

type TaskEnvironment struct {
	Revision string            `json:"revision"`
	Values   map[string]string `json:"values"`
}

func (e *TaskEnvironment) revision() string {
	if e == nil {
		return ""
	}
	return e.Revision
}

var envRevision = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
var envKey = regexp.MustCompile("^[a-zA-Z_][a-zA-Z0-9_]{0,63}$")

// Mirror project-environment-policy.ts; the effective child process is also
// authoritative for keys introduced by a new image or deployment.
func (e *TaskEnvironment) apply(cmd *exec.Cmd) bool {
	if !envRevision.MatchString(e.Revision) || len(e.Values) == 0 || len(e.Values) > 32 {
		return false
	}
	reserved := map[string]bool{}
	for _, name := range strings.Fields(`ALL_PROXY BASH_ENV BASHOPTS CDPATH CI CONSTRUCTOR CURL_CA_BUNDLE ENV GCONV_PATH GLIBC_TUNABLES HOME HOSTNAME HTTP_PROXY HTTPS_PROXY IFS LANG LOGNAME NODE_EXTRA_CA_CERTS NODE_OPTIONS NODE_PATH NODE_VERSION NO_PROXY OLDPWD OPENSSL_CONF OPENSSL_MODULES PATH PERL5LIB PERL5OPT PROMPT_COMMAND PROTOTYPE PWD PYTHONHOME PYTHONPATH RUBYLIB RUBYOPT SHELL SHELLOPTS SSL_CERT_DIR SSL_CERT_FILE TERM TMPDIR USER YARN_VERSION __PROTO__`) {
		reserved[name] = true
	}
	for _, pair := range cmd.Env {
		key, _, _ := strings.Cut(pair, "=")
		reserved[strings.ToUpper(key)] = true
	}
	prefixes := strings.Fields(`ATE_ AX_ BROWSER_ CI_ CODEGRAPH_ CODEX_ COPILOT_ CLAUDE_ DOCKER_ DYLD_ GIT_ GITLAB_ GL_ GLAB_ LC_ LD_ NODE_REPL_ OPENAI_ ANTHROPIC_ OPENCODE_ PLAYWRIGHT_ RTK_ RUNNER_ SELENIUM_ SSH_ SUBSTRATE_`)
	names := strings.Fields("PATH SHELL HOME LANG LC_ALL USER LOGNAME TMPDIR SSL_CERT_FILE GIT_SSL_CAINFO NODE_EXTRA_CA_CERTS CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE")
	total := 0
	for name, value := range e.Values {
		key := strings.ToUpper(name)
		total += len(value)
		if !envKey.MatchString(name) || reserved[key] || len(value) > 4096 || total > 16384 || strings.ContainsRune(value, 0) {
			return false
		}
		for _, prefix := range prefixes {
			if strings.HasPrefix(key, prefix) {
				return false
			}
		}
		reserved[key] = true
		names = append(names, name)
	}
	sort.Strings(names)
	// Keep values out of arguments. This task's shell gets only explicitly
	// enumerated names, including project names that contain TOKEN/KEY/SECRET.
	allow, _ := json.Marshal(names)
	cmd.Args = append([]string{cmd.Args[0], "-c", "shell_environment_policy.include_only=" + string(allow),
		"-c", "shell_environment_policy.ignore_default_excludes=true"}, cmd.Args[1:]...)
	for key, value := range e.Values {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	return true
}
