# npm distribution

This is a zero-dependency launcher for the standalone Go client, with both supported binaries included in one scoped npm package. Installation has no lifecycle scripts and the launcher makes no runtime downloads. It checks the selected binary against the packaged integrity manifest and forwards arguments and terminal streams to the native client.

Build a fresh version and prepare a package under the authenticated npm user's scope:

```sh
CI_AGENT_VERSION=0.2.1 sh cli/build.sh
npm whoami --registry=https://registry.npmjs.org/
node cli/npm/prepare.mjs --scope YOUR_NPM_USER --version 0.2.1 --release-dir cli/dist/releases/0.2.1
```

The preparer creates `cli/npm/dist/USER-VERSION/` and refuses to overwrite it. Check package availability with the official registry before publishing; an E404 means absent, while other failures do not establish availability. Never derive the npm username from the GitLab username.

Before publishing, inspect `npm pack --json --ignore-scripts` and scan the six packaged files. The package has only its manifest, README, launcher, integrity manifest and two native binaries. It carries no repository configuration or credentials. Confirm local native execution and watch semantics using:

```sh
CI_AGENT_TEST_RELEASE_DIR="$PWD/cli/dist/releases/0.2.1" node --test cli/npm/prepare.node-test.mjs
```

Run `npm publish --access public --registry=https://registry.npmjs.org/` from the prepared directory, using the current account's real login and any requested OTP. No token should be copied into source files. After publishing, verify the exact version and registry integrity metadata; only then advertise its `npx @USER/ci-agent@VERSION` command.

The native `curl | sh` installer remains independent of npm and Node.js. `attach` and `connect` both refer to an existing Task; `attach` watches and `connect` adds the independent control authorization flow on actual input. The same native binary also connects to an existing writable Session: `CI_AGENT_SESSION_TOKEN=SESSION_TOKEN ci-agent attach TASK_ID --url WS_URL` or `--token-file FILE` (`--token` still works but leaves the token in process listings and shell history). It waits for `ci-agent-terminal.v1` Ready before reading input and restores local raw terminal mode on detach. The older Node Session script remains available for legacy deployments. Third-party dependency notices are included in the prepared README and embedded in the native binary (`--licenses`).
