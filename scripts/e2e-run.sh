#!/bin/sh
# Run the e2e vitest scenarios (issue #65) against an already-running e2e
# stack (see scripts/e2e-up.sh). Does NOT start/stop the stack itself.
#
# Usage: scripts/e2e-run.sh --mode mock [--scenarios <tags|all>] [--env-file PATH]
#
#   --mode mock        selects deploy/e2e.env.<mode> by default (matches
#                       scripts/e2e-up.sh / e2e-preflight.sh conventions) and
#                       is exported as E2E_MODE for tests/e2e/support/env.ts
#                       and tests/e2e/vitest.config.ts. mock (fake-codex) is
#                       the only mode.
#   --scenarios TAGS    comma-separated tags to run, matching the labels
#                       produced by scripts/e2e-select.mjs (webhook, worker,
#                       reporter, plan, or "all"/omitted for every scenario
#                       file). Tags map to file name substrings via TAG_FILES
#                       below — kept in sync with each scenario's leading
#                       "// @covers ..." comment.
#   --env-file PATH     overrides the default deploy/e2e.env.<mode> file.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT_DIR"

MODE=""
SCENARIOS="all"
ENV_FILE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --scenarios)
      SCENARIOS="${2:-all}"
      shift 2
      ;;
    --env-file)
      ENV_FILE="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

# mock is the only mode (the real-agent mode was removed).
if [ "$MODE" != "mock" ]; then
  echo "Usage: $0 --mode mock [--scenarios <tags|all>] [--env-file PATH]" >&2
  exit 1
fi

if [ -z "$ENV_FILE" ]; then
  ENV_FILE="deploy/e2e.env.$MODE"
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "env file not found: $ENV_FILE (copy deploy/e2e.env.example and fill in secrets)" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

export E2E_MODE="$MODE"

# --- resolve --scenarios tags to concrete test files ------------------------
#
# Each *.e2e.ts file declares its coverage tags in a leading
# "// @covers webhook,worker,reporter" style comment; this table must stay in
# sync with those comments. That sync is machine-checked by
# tests/e2e-select.test.ts, which executes resolve_files() itself and compares
# it against the selector's mirror of this table.
#
# NOTE: webhook|worker|reporter deliberately still share one arm. Splitting
# them was measured and declined: regression.e2e.ts asserts on all four tags
# and is ~46% of suite wall-clock, so it lands in every tag's expansion and no
# non-"all" selection can drop it. Over the last 200 commits a fully split
# table saves 0.77% of cost-weighted e2e time (~6s of 766s) while creating
# real ways to under-select. tests/e2e-select.test.ts pins that arithmetic.
ALL_FILES="tests/e2e/mr-review.e2e.ts tests/e2e/issue-plan.e2e.ts tests/e2e/slash-commands.e2e.ts tests/e2e/negative.e2e.ts tests/e2e/regression.e2e.ts tests/e2e/review-view.e2e.ts"

resolve_files() {
  tags="$1"
  if [ "$tags" = "all" ] || [ -z "$tags" ]; then
    echo "$ALL_FILES"
    return
  fi
  matched=""
  old_ifs="$IFS"
  IFS=,
  for tag in $tags; do
    case "$tag" in
      webhook|worker|reporter)
        matched="$matched tests/e2e/mr-review.e2e.ts"
        matched="$matched tests/e2e/issue-plan.e2e.ts"
        matched="$matched tests/e2e/slash-commands.e2e.ts"
        matched="$matched tests/e2e/negative.e2e.ts"
        matched="$matched tests/e2e/regression.e2e.ts"
        matched="$matched tests/e2e/review-view.e2e.ts"
        ;;
      plan)
        matched="$matched tests/e2e/issue-plan.e2e.ts"
        matched="$matched tests/e2e/negative.e2e.ts"
        matched="$matched tests/e2e/regression.e2e.ts"
        ;;
      *)
        echo "Unknown scenario tag: $tag" >&2
        IFS="$old_ifs"
        exit 1
        ;;
    esac
  done
  IFS="$old_ifs"
  # de-duplicate while preserving order
  echo "$matched" | tr ' ' '\n' | awk 'NF && !seen[$0]++' | tr '\n' ' '
}

FILES=$(resolve_files "$SCENARIOS")
if [ -z "$(echo "$FILES" | tr -d '[:space:]')" ]; then
  echo "no scenario files matched tags: $SCENARIOS" >&2
  exit 1
fi

echo "== running e2e scenarios (mode=$MODE, scenarios=$SCENARIOS) =="
# shellcheck disable=SC2086
pnpm exec vitest run --config tests/e2e/vitest.config.ts $FILES
