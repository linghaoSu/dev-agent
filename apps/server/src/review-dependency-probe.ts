// The server assembles the prompt before the Actor chooses a cache. Check
// only metadata in the live checkout. A populated index alone cannot prove
// that every package needed by this revision was restored.
export const reviewDependencyProbe = [
  'if test -d node_modules && test ! -L node_modules && test -n "$(find node_modules -mindepth 1 -maxdepth 1 ! -name \'.*\' -print -quit)"; then echo modules-present;',
  'elif test -n "$(find /run/ci-agent-vue-cache/store/v*/index -type f -name \'*.json\' -readable -print -quit 2>/dev/null)"; then echo store-only;',
  "else echo no-store; fi",
].join(" ");
