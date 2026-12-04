import { Link } from "react-router-dom";

import type { DiffSnapshot, ProfileFilteredFinding, ReviewViewProfileFiltered } from "@ci-agent/shared";
import { ProfileFilteredList, useProfileFilteredRestore } from "../../components/ProfileFilteredList.tsx";
import { Icon } from "./icons.tsx";
import { tip } from "./Tooltip.tsx";
import { filteredDotTitle, filteredFindingHref } from "./profile-filtered.ts";

/**
 * project-profile-design §2.2.10 方案 A: the sidebar's collapsed
 * 「已按项目画像过滤 · N」 section and the grey dot beside a filtered line.
 * The section shows nothing when the review filtered nothing. The list itself
 * is shared with the task detail (`components/ProfileFilteredList.tsx`).
 */

export function ProfileFilteredSection({ filtered, diff }: { filtered: ReviewViewProfileFiltered | undefined; diff: DiffSnapshot }) {
  const state = useProfileFilteredRestore(filtered);
  if (!filtered || filtered.findings.length === 0) return null;
  return (
    <details className="rv-profile-filtered">
      <summary className="rv-expand-title">
        <Icon className="rv-chevron" name="chevron" />
        已按项目画像过滤 · {state.pending}
      </summary>
      <p className="rv-profile-filtered-lead">与本项目已否决的意见相似，未发布到 GitLab。</p>
      <ProfileFilteredList
        buttonClassName="rv-btn"
        canRestore={filtered.canRestore}
        state={state}
        titleLink={(finding, title) => {
          const href = filteredFindingHref(finding, diff);
          return href ? <Link className="rv-profile-filtered-title" title={finding.path} to={href}>{title}</Link> : undefined;
        }}
      />
    </details>
  );
}

/** The grey dot beside a line number; hovering says how many findings were filtered there, never what they said. */
export function FilteredDot({ items }: { items: readonly ProfileFilteredFinding[] | undefined }) {
  if (!items?.length) return null;
  const title = filteredDotTitle(items);
  return <span aria-label={title} className="rv-filtered-dot" role="img" tabIndex={0} {...tip(title)} />;
}
