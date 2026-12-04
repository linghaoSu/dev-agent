import { useState } from "react";
import type { DiffFile, ReviewViewFindingTrack } from "@ci-agent/shared";

import { Icon } from "./icons.tsx";
import { filePath } from "./model.ts";

/**
 * docs/design/review-view-design.md §19.6.1 on the console side: the
 * previous review's findings on this head, as thin strips under the line
 * they are at (or, not on a line the diff shows, at the top of the file).
 */

export type TrackItem = ReviewViewFindingTrack["items"][number];

/** The track's items by `path\0line` of where they show, and those of each path that show on no line. */
export interface FindingTrackIndex {
  byLine: ReadonlyMap<string, TrackItem[]>;
  byPath: ReadonlyMap<string, TrackItem[]>;
}

export function indexFindingTrack(track: ReviewViewFindingTrack | undefined): FindingTrackIndex | undefined {
  if (!track || track.items.length === 0) return undefined;
  const byLine = new Map<string, TrackItem[]>();
  const byPath = new Map<string, TrackItem[]>();
  for (const item of track.items) {
    const at = item.at ?? item.was;
    const key = `${at.path}\0${at.line}`;
    byLine.set(key, [...(byLine.get(key) ?? []), item]);
    byPath.set(at.path, [...(byPath.get(at.path) ?? []), item]);
  }
  return { byLine, byPath };
}

/** The items of a file that sit on no new-side line the diff shows: listed above its hunks. */
export function unplacedTrackItems(index: FindingTrackIndex, file: DiffFile): TrackItem[] {
  const shown = new Set(file.hunks.flatMap((hunk) => (hunk.lines ?? []).map((line) => line.newLine).filter((line): line is number => line !== undefined)));
  return (index.byPath.get(filePath(file)) ?? []).filter((item) => !shown.has((item.at ?? item.was).line));
}

const FATE: Record<TrackItem["fate"], { label: (item: TrackItem) => string; tone: string; icon: string }> = {
  maybe_resolved: { label: () => "可能已解决", tone: "rv-track-resolved", icon: "check" },
  persists: { label: () => "仍存在", tone: "rv-track-persists", icon: "warning" },
  moved: { label: (item) => `位置已迁移：原在第 ${item.was.line} 行`, tone: "rv-track-moved", icon: "move" },
  not_reported: { label: () => "未再报告", tone: "rv-track-quiet", icon: "history" },
};

function TrackStrip({ item }: { item: TrackItem }) {
  const [open, setOpen] = useState(false);
  const fate = FATE[item.fate];
  return (
    <div className={`rv-track ${fate.tone}`} role="note">
      <button aria-expanded={open} className="rv-track-head" onClick={() => setOpen((current) => !current)} type="button">
        <Icon name={fate.icon as never} />
        <span>上一轮的发现 · {fate.label(item)}</span>
        <span className="rv-track-title">{item.title}</span>
        <span className="rv-track-toggle">
          查看原发现 <Icon className="rv-chevron" name={open ? "down" : "chevron"} />
        </span>
      </button>
      {open ? (
        <div className="rv-track-body">
          {item.severity ? <span className="rv-mini-badge">{item.severity}</span> : null}
          <p>{item.excerpt}</p>
          <p className="rv-faint">
            原位置 <code>{item.was.path}:{item.was.line}</code>
            {item.fate === "not_reported" ? "；这次的审查没有再提，代码与当时相同，不代表已解决。" : ""}
            {item.fate === "maybe_resolved" ? "；所在的代码已被改动，这次的审查也没有再提。只是位置与内容比对的结果，讨论不会被自动解决。" : ""}
          </p>
          {item.noteUrl ? (
            <a href={item.noteUrl} rel="noopener noreferrer" target="_blank">
              在 GitLab 中查看讨论 <Icon name="external" />
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The items whose file is not in this diff at all (reverted to the target branch, say): listed at the top of the file view. */
export function trackItemsOutsideDiff(index: FindingTrackIndex, files: readonly DiffFile[]): TrackItem[] {
  const paths = new Set(files.map((file) => filePath(file)));
  return [...index.byPath].filter(([path]) => !paths.has(path)).flatMap(([, items]) => items);
}

/** Strips under one diff row. */
export function FindingTrackRows({ items, colSpan }: { items: readonly TrackItem[]; colSpan: number }) {
  if (items.length === 0) return null;
  return (
    <tr className="rv-track-row">
      <td className="rv-track-cell" colSpan={colSpan}>
        {items.map((item, position) => (
          <TrackStrip item={item} key={`${item.title}-${position}`} />
        ))}
      </td>
      <td className="rv-annotation-cell" />
    </tr>
  );
}

/** Strips at the top of a file, for items on no line the diff shows; with `title`, the page's list of items outside the diff. */
export function FindingTrackFileList({ items, title }: { items: readonly TrackItem[]; title?: string }) {
  if (items.length === 0) return null;
  return (
    <div className={title ? "rv-track-file rv-track-page" : "rv-track-file"}>
      {title ? <div className="rv-track-page-title">{title}</div> : null}
      {items.map((item, position) => (
        <TrackStrip item={item} key={`${item.title}-${position}`} />
      ))}
    </div>
  );
}
