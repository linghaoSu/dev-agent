#!/bin/sh
# Bound a network-dependent command so a stalled download fails fast instead of
# burning the job timeout.
#
# Prisma's engine fetch (@prisma/fetch-engine downloadZip) calls fetch() with no
# timeout, so a black-holed connection to the engine host hangs forever. Job
# 2798227 sat for exactly 60 minutes and was killed by the job timeout, having
# logged nothing useful. This wrapper turns that into a bounded, legible failure.
#
# It does NOT retry. The mirror below is what makes a stall unlikely; a retry
# here would only add ways to be wrong. `timeout -k` reports a killed child as
# 137, which is also the OOM-killer's status, so a retry loop cannot tell a
# stalled download from a container that ran out of memory — it would retry the
# OOM and report it as a network stall. Worse, the jobs that run this carry
# `retry: max: 2`, so an in-script retry multiplies rather than adds. One
# bounded attempt, with the real exit code preserved, is the honest contract.
#
# POSIX sh only — the CI image is node:22-alpine, where /bin/sh is BusyBox ash.
# `timeout` is BusyBox's applet: positional SECS, `-k KILL_SECS` supported, and
# no GNU long options are used.
#
# Usage: sh scripts/with-network-timeout.sh <seconds> <command> [args...]
#
# IMPORTANT: do not invoke this inside a command substitution -- `$(...)` reads
# until the pipe closes, and BusyBox `timeout` signals only its direct child, so
# a surviving grandchild keeps the pipe open and the caller wedges anyway.
set -eu

TIMEOUT_SECS="$1"
shift

if ! command -v timeout >/dev/null 2>&1; then
  # macOS and other hosts without coreutils `timeout`. Run unbounded rather than
  # breaking local development, but say so loudly: this is the un-fixed path.
  echo "with-network-timeout: WARNING: no 'timeout' binary; running UNBOUNDED: $*" >&2
  exec "$@"
fi

# `timeout ... && status=0 || status=$?` rather than `if timeout ...; then`: in
# BusyBox ash a following `$?` reports the *if statement's* status, not the
# command's, which would silently report a hang as success.
status=0
timeout -k 10 "$TIMEOUT_SECS" "$@" && status=0 || status=$?

if [ "$status" -eq 0 ]; then
  exit 0
fi

# 137 (SIGKILL, from the -k escalation) and 143 (SIGTERM) are what a kill looks
# like; anything else is the command's own failure. Either way the status is
# passed through unchanged — the message only makes the log legible.
if [ "$status" -eq 137 ] || [ "$status" -eq 143 ] || [ "$status" -eq 124 ]; then
  echo "with-network-timeout: '$*' exceeded ${TIMEOUT_SECS}s and was killed (status $status)." >&2
  echo "with-network-timeout: a network fetch is most likely stalling; an OOM kill also reports 137." >&2
else
  echo "with-network-timeout: '$*' failed with status $status." >&2
fi

exit "$status"
