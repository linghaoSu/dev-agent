import type { Task, TaskAuthCredentialSource } from "@ci-agent/shared";

/**
 * The credential a single launch ended up on, plus the hierarchy layer it came
 * from. Every field is required: half an attribution has nothing to show and
 * would only produce records the console cannot render consistently.
 */
export interface CredentialAttribution {
  credentialId: string;
  ownerUsername: string;
  /** Snapshot of AgentCredential.label, which is a non-null column. */
  label: string;
  source: TaskAuthCredentialSource;
}

/**
 * The single seam launch paths use to ask for credential attribution.
 *
 * `undefined` means this run has no attribution to record, and the caller must
 * then skip the stamp AND the log line entirely — that is the legacy (no
 * resolver injected) behaviour, which must stay byte-identical to today's.
 *
 * Takes the whole `Task` on purpose: a real resolver needs
 * `project.pathWithNamespace` (group bindings key on it), `payload` (an
 * explicitly requested credential rides there) and `triggerActor` — narrowing
 * the parameter now would force a signature change later.
 */
export type CredentialAttributionResolver = (task: Task) => Promise<CredentialAttribution | undefined>;

const SOURCE_LABELS: Record<TaskAuthCredentialSource, string> = {
  explicit: "显式指定",
  project: "项目",
  group: "群组",
  system: "系统",
};

/** Chinese label for a credential's hierarchy layer, shared with GitLab notes. */
export function credentialSourceLabel(source: TaskAuthCredentialSource): string {
  return SOURCE_LABELS[source];
}

/**
 * Same table, but keyed by an arbitrary string so the lookup can miss. Note
 * writers need this: a hand-built record can carry a layer outside the union,
 * and the note path must degrade to the raw value rather than throw or render
 * `undefined`. Keep the `string | undefined` type — narrowing it back to
 * `string` would turn the caller's fallback into dead code that a cleanup pass
 * would delete.
 */
function sourceLabelOrRaw(source: string): string {
  const labels: Partial<Record<string, string>> = SOURCE_LABELS;
  return labels[source] ?? source;
}

/**
 * The only text about an attribution that may leave the server — worker logs
 * and GitLab notes both go through here. `ownerUsername` is deliberately
 * never rendered: an @-mention would ping the owner on every task, and it
 * broadcasts who bound a credential to every merge request participant. The
 * credential `label` names it instead.
 */
export function credentialAttributionLogLine(attribution: CredentialAttribution): string {
  return `使用凭证：${attribution.label}，来自 ${credentialSourceLabel(attribution.source)}`;
}

/**
 * The GitLab note for a BLOCKED_CREDENTIAL_SCOPE task. Every denied reason
 * renders as this one sentence: `owner_inactive` / `owner_lost_access` /
 * `explicit_not_allowed` would tell every merge request participant who bound
 * a credential and who got deactivated. The concrete reason stays in the
 * worker log and the audit record.
 */
export function credentialDeniedNote(input: { agent: string; consoleUrl: string }): string {
  return [
    "### CI Agent 未找到可用凭证",
    "",
    `本次任务需要 ${input.agent} 凭证，但当前项目没有可用的绑定。`,
    "",
    // 不写死「项目设置页」：项目级绑定入口属 P1-10/P1-11，尚未上线，
    // 现在指过去只会让人在系统设置页找不到备注说的东西。
    `请联系有权限的成员前往 [CI Agent 控制台](${input.consoleUrl}) 配置 ${input.agent} 凭证，完成后重新触发该任务。`,
  ].join("\n");
}

/**
 * The subset of an attribution that may appear in a GitLab note. The real
 * guard is at the call site, which projects the two fields into a fresh
 * object literal: TypeScript only applies excess property checks to literals,
 * so this type cannot stop a whole record from being passed through a
 * variable.
 */
type CredentialAttributionDisplay = Partial<Pick<CredentialAttribution, "label" | "source">>;

/**
 * The attribution line for a GitLab status note, or `""` when there is
 * nothing to show. Both fields must be present: half an attribution renders
 * `undefined` in a note every merge request participant can read. The owner
 * is deliberately absent — an @-mention would ping the owner on every task.
 */
export function credentialAttributionNoteLine(attribution: CredentialAttributionDisplay | undefined): string {
  const label = attribution?.label;
  const source = attribution?.source;
  if (!label || !source) {
    return "";
  }
  // Both text outputs share SOURCE_LABELS (see sourceLabelOrRaw): the worker
  // log line and this note must never word the same fact two ways.
  return `- 凭证：${label}，来自 ${sourceLabelOrRaw(source)}`;
}

export function quotaExhaustedMessage(retryAt?: string): string {
  return retryAt
    ? `当前模型额度不足。提供方报告的重置时间为 ${retryAt}，届时可重新触发。`
    : "已绑定凭证，但额度已耗尽。请在额度恢复后重新触发，或配置其他可用凭证。";
}

/** Keep permission failures generic. Only the aggregate quota notice above
 * may distinguish exhaustion, without naming a credential or its owner. */
export function credentialDeniedNoteText(display?: CredentialAttributionDisplay): string {
  const base = "未找到可用凭证（no_credential_bound）。请联系管理员为该项目绑定凭证后重试。";
  const label = display?.label;
  const source = display?.source;
  if (!label || !source) {
    return base;
  }
  return `${base} 上次归属：${label}，来自 ${sourceLabelOrRaw(source)}。`;
}
