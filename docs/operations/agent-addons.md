# Operator-built agent images

[简体中文](../zh/operations/agent-addons.md)

The public runner includes Codex and OpenCode. The public AX runner inherits the
same agent set. Deployments that select Claude Code or Cursor must supply a
compatible operator-managed image before switching their runner configuration.

## Build with authorization

Use isolated remote CI. Confirm that your authorization covers installing and
running the original vendor CLI and distributing your derived image to its
intended users. Keep user credentials out of the image and give authorized users
the vendor's own authentication flow. The recipe retains the original binaries.

- [Claude Code license and conditions for preinstallation](https://code.claude.com/docs/en/legal-and-compliance)
- [Cursor software terms](https://cursor.com/terms-of-service)

For Linux amd64, use `docker/runner-agent-addons.Dockerfile` with a full digest
reference. It installs Claude Code 2.1.336 from the official npm lock, uses the
official Cursor Linux archive for the pinned release, checks its SHA-256, and
runs both version probes with a temporary home. It inherits the base entrypoint,
PTY helpers, configured account directories, and build caches.

```bash
docker buildx build --platform linux/amd64 \
  --build-arg PUBLIC_RUNNER_IMAGE="$BASE_IMAGE_DIGEST" \
  --file docker/runner-agent-addons.Dockerfile \
  --tag "$AUTHORIZED_DERIVED_IMAGE" \
  --push .
```

Use the digest from the finished, verified push to configure your deployment.
The base for a Docker deployment is the `runner` digest in the release manifest.
Point `CLAUDE_RUNNER_IMAGE` and `CURSOR_RUNNER_IMAGE` to the compatible derived
digest, or keep an operator-built image as the default if selected agents rely on
that default. The AX base is the independently verified `ax-runner` digest. Set
`AX_RUNNER_IMAGE` to its AX-specific derivative if that cluster needs the
additional agents.

Before switching, verify the selected agent starts through its normal entrypoint,
its authorization and PTY work, and its existing home and caches remain
available. Leave existing session image identities in place until their normal
lifecycle ends.
