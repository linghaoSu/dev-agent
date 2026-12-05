import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const taskFiles = new URL("../../apps/server/src/ax-task-files.ts", import.meta.url);
const source = await readFile(taskFiles, "utf8");
const importAnchor = 'import { RUNNER_SKILL_ROOT } from "./skills/resolver.ts";';
const insertAnchor = '  const publishedReviewPath = "mr-ask/published-review.json";';
assert.equal(source.split(importAnchor).length, 2);
assert.equal(source.split(insertAnchor).length, 2);
assert(!source.includes("fixtureBrowserGrants"));
await writeFile(taskFiles, source
  .replace(importAnchor, 'import { fixtureBrowserGrants } from "../../../fixtures/ax-selenium-worker/private-grants.mts";\n' + importAnchor)
  .replace(insertAnchor, `  const browserGrant = fixtureBrowserGrants.get(input.config.seleniumRemoteUrl ?? "");
  if (browserGrant) {
    const target = "browser/grant";
    add({ path: target, content: browserGrant });
    env.CI_AGENT_SELENIUM_GRANT_FILE = \`\${home}/\${target}\`;
  }
` + insertAnchor));
