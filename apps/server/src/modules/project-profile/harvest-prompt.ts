/**
 * The `profile-harvest` prompt block (project-profile-design §2.2.9): what a
 * `PROFILE_HARVEST` agent reads, what it may propose, and the JSON its final
 * message must be. The server parses that JSON in phase 3
 * (`modules/project-profile/harvest-apply.ts`); change the two together.
 */
import { PROFILE_RULE_CATEGORIES, PROFILE_RULE_LIMITS, PROFILE_RULE_STRENGTHS, PROFILE_RULE_TRIGGERS } from "@ci-agent/shared";

import { PROFILE_HARVEST_INPUT_FILE } from "../../ports/project-platform-input.ts";
import { dockerProjectPlatformInputPath } from "../../workspace-container-path.ts";

/** The file phase 1 writes into the task's scratch directory. */
export { PROFILE_HARVEST_INPUT_FILE } from "../../ports/project-platform-input.ts";
/** §2.2.4: candidates kept from one run. */
export const PROFILE_HARVEST_MAX_CANDIDATES = 15;

export const PROFILE_HARVEST_STATEMENT = [
  "Task: Extract this project's review conventions from what happened on its recently merged or closed merge requests.",
  "Use only the supplied evidence and do not modify files, commit, or push.",
].join("\n\n");

export function profileHarvestInstructions(path = dockerProjectPlatformInputPath(PROFILE_HARVEST_INPUT_FILE)): string {
  return [
    `Input: \`${path}\`. Read it first.`,
    "- If the input includes `projectReference`, its `path` is a read-only checkout at `headSha`. Use it only to clarify the evidence in the input.",
    "- `rules`: the project's active and candidate rules (`seq`, `title`, `category`, `strength`, `status`, `globs`).",
    "- `comments`: review comments people wrote on those merge requests, with the code each was anchored to (`snippet`) when it could be read, and the resulting code diff (`resolutionDiff`) when the author changed that code before the merge.",
    "- `rejectedFindings`: findings the CI Agent posted that people rejected: resolved without changing the code, or answered with a refusal to fix.",
    "- `fixRewrites`: lines the CI Agent committed that a person later rewrote (`after`) or removed (`change: \"reverted\"`) before the merge.",
    "- `repliesToClassify`: replies to CI Agent findings whose stance is unclear.",
    "Every item carries a `key`. Those keys are the only evidence you may cite.",
    "",
    "What to propose:",
    "- Conventions that would apply to other merge requests of this project, not remarks about one particular change. One comment is enough only when it states a general rule; otherwise prefer what recurs across merge requests or people.",
    "- When a comment carries `resolutionDiff` showing how the team actually fixed or refactored the code, capture both what to watch for and the preferred way to write or fix it (`category: \"fix-style\"` or `triggers` including `\"fix\"`, with concise `examples: { bad, good }` when helpful).",
    "- From `rejectedFindings`: what the CI Agent should stop raising (`strength: \"avoid\"`).",
    "- From `fixRewrites`: how fixes should be written in this project (`category: \"fix-style\"`).",
    "- When items back an existing rule in `rules`, cite them with `action: \"support\"` and that rule's `seq` instead of proposing it again. Never restate an existing rule as new.",
    "- For each entry of `repliesToClassify`, say whether the reply agrees with the finding, disagrees with it (will not fix it, it is by design, the finding is wrong), or is unclear.",
    "- Propose nothing when nothing qualifies: an empty `candidates` array is a valid answer.",
    "",
    "Output: your final message is one fenced ```json block of this shape, with nothing after it:",
    "```json",
    "{",
    "  \"candidates\": [",
    "    { \"action\": \"new\", \"title\": \"...\", \"body\": \"...\", \"why\": \"...\", \"category\": \"style\", \"strength\": \"should\",",
    "      \"globs\": [\"src/views/**\"], \"languages\": [\"vue\"], \"triggers\": [\"review\", \"fix\"],",
    "      \"examples\": { \"bad\": \"...\", \"good\": \"...\" },",
    "      \"evidence\": [\"note:466:9912\", \"outcome:<taskId>:3\"], \"confidence\": 0.7 },",
    "    { \"action\": \"support\", \"seq\": 12, \"evidence\": [\"fix:ab12cd34:src/a.ts:40\"] }",
    "  ],",
    "  \"replies\": [{ \"key\": \"note:470:9950\", \"stance\": \"disagree\" }]",
    "}",
    "```",
    `- \`category\`: one of ${PROFILE_RULE_CATEGORIES.join(", ")}. \`strength\`: one of ${PROFILE_RULE_STRENGTHS.join(", ")}. \`triggers\`: any of ${PROFILE_RULE_TRIGGERS.join(", ")} (default review and fix).`,
    `- \`title\` (at most ${PROFILE_RULE_LIMITS.title} characters) and \`body\` (at most ${PROFILE_RULE_LIMITS.body}) are written as an instruction to a reviewer; \`why\` (optional, at most ${PROFILE_RULE_LIMITS.why}) says what goes wrong otherwise; \`examples\` (optional, \`bad\` / \`good\`, each at most ${PROFILE_RULE_LIMITS.example} characters) illustrates the before/after convention. \`globs\` (at most ${PROFILE_RULE_LIMITS.pathGlobs}) narrow the rule to the paths it is about, empty for the whole project; \`languages\` are file extensions without the dot.`,
    "- `evidence`: one or more keys copied verbatim from the input. An entry citing a key the input does not have is discarded, and so is a `support` entry whose `seq` is not an active or candidate rule.",
    `- At most ${PROFILE_HARVEST_MAX_CANDIDATES} candidates; \`confidence\` is between 0 and 1. \`stance\` is one of agree, disagree, unclear.`,
  ].join("\n");
}
