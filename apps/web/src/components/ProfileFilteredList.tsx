import { useState, type ReactNode } from "react";

import type { ProfileFilteredFinding, ReviewViewProfileFiltered } from "@ci-agent/shared";
import { ApiError, restoreProfileFilteredFinding } from "../api.ts";
import { filteredMeta, filteredSampleText, pendingFilteredCount } from "./profile-filtered-shared.ts";

/**
 * project-profile-design §2.2.10: the list of findings the project profile
 * kept off GitLab, with 「这条不该被过滤」 for Maintainers. Shared by the
 * review view's sidebar section and the task detail, so a review whose
 * summary note links to either can be restored from it.
 */

export interface ProfileFilteredState {
  findings: ProfileFilteredFinding[];
  /** Still held back (restored ones are listed but not counted). */
  pending: number;
  busy: number | null;
  errors: ReadonlyMap<number, string>;
  restore: (finding: ProfileFilteredFinding) => Promise<void>;
}

/** The findings with this page's restores applied, and the restore action. */
export function useProfileFilteredRestore(filtered: ReviewViewProfileFiltered | undefined): ProfileFilteredState {
  const [restored, setRestored] = useState<ReadonlyMap<number, ProfileFilteredFinding["overriddenBy"]>>(new Map());
  const [busy, setBusy] = useState<number | null>(null);
  const [errors, setErrors] = useState<ReadonlyMap<number, string>>(new Map());
  const findings = (filtered?.findings ?? []).map((finding) => (restored.has(finding.index) ? { ...finding, overriddenBy: restored.get(finding.index) } : finding));
  const restore = async (finding: ProfileFilteredFinding) => {
    if (!filtered) return;
    setBusy(finding.index);
    try {
      const result = await restoreProfileFilteredFinding(filtered.projectId, filtered.taskId, finding.index);
      setRestored((current) => new Map([...current, [finding.index, result.finding.overriddenBy]]));
      setErrors((current) => { const next = new Map(current); next.delete(finding.index); return next; });
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : "恢复失败";
      setErrors((current) => new Map([...current, [finding.index, message]]));
    } finally {
      setBusy(null);
    }
  };
  return { findings, pending: pendingFilteredCount(filtered ? { ...filtered, findings } : undefined), busy, errors, restore };
}

export function ProfileFilteredList({
  state,
  canRestore,
  titleLink,
  buttonClassName,
}: {
  state: ProfileFilteredState;
  canRestore: boolean;
  /** Wraps a finding's title in a link (a diff line in the review view, the GitLab file in the task detail). */
  titleLink?: (finding: ProfileFilteredFinding, title: string) => ReactNode;
  buttonClassName: string;
}) {
  return (
    <ul className="rv-profile-filtered-list">
      {state.findings.map((finding) => {
        const sample = filteredSampleText(finding.sample);
        const title = finding.title || finding.body.split("\n")[0] || "（无标题）";
        const error = state.errors.get(finding.index);
        return (
          <li className={finding.overriddenBy ? "rv-profile-filtered-item rv-restored" : "rv-profile-filtered-item"} key={finding.index}>
            {titleLink?.(finding, title) ?? <span className="rv-profile-filtered-title">{title}</span>}
            <span className="rv-profile-filtered-meta" title={finding.path}>{filteredMeta(finding)}</span>
            <span className="rv-profile-filtered-sample">
              最相似：{sample.quote}
              {sample.source ? (finding.sample.url
                ? <> <a href={finding.sample.url} rel="noreferrer" target="_blank">{sample.source}</a></>
                : <> {sample.source}</>) : null}
            </span>
            {finding.overriddenBy ? (
              <span className="rv-profile-filtered-done">
                已由 {finding.overriddenBy.username ? `@${finding.overriddenBy.username}` : "维护者"} 恢复
                {finding.overriddenBy.noteUrl ? <> · <a href={finding.overriddenBy.noteUrl} rel="noreferrer" target="_blank">查看评论</a></> : null}
              </span>
            ) : canRestore ? (
              <button className={`${buttonClassName} rv-profile-filtered-restore`} disabled={state.busy !== null} onClick={() => void state.restore(finding)} type="button">
                {state.busy === finding.index ? "恢复中…" : "这条不该被过滤"}
              </button>
            ) : null}
            {error ? <span className="rv-profile-filtered-error" role="alert">{error}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** The task detail's section: the same list, title linked to the file at the reviewed head on GitLab. */
export function TaskProfileFiltered({
  filtered,
  blobUrl,
}: {
  filtered: ReviewViewProfileFiltered | undefined;
  blobUrl: (finding: ProfileFilteredFinding) => string | undefined;
}) {
  const state = useProfileFilteredRestore(filtered);
  if (!filtered || filtered.findings.length === 0) return null;
  return (
    <section aria-label="已按项目画像过滤" className="rv-profile-filtered task-profile-filtered">
      <h3 className="task-profile-filtered-title">已按项目画像过滤 · {state.pending}</h3>
      <p className="rv-profile-filtered-lead">与本项目已否决的意见相似，未发布到 GitLab。{filtered.canRestore ? "维护者可以把误判的意见补发到 MR。" : ""}</p>
      <ProfileFilteredList
        buttonClassName="text-button"
        canRestore={filtered.canRestore}
        state={state}
        titleLink={(finding, title) => {
          const href = blobUrl(finding);
          return href ? <a className="rv-profile-filtered-title" href={href} rel="noreferrer" target="_blank" title={finding.path}>{title}</a> : undefined;
        }}
      />
    </section>
  );
}
