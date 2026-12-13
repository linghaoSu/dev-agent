import { reviewScreenshots } from "@ci-agent/shared";
import { PlayCircle } from "lucide-react";
import { createContext, useContext, type ReactNode } from "react";
import type { BrowserArtifactOperation } from "../api.ts";

export const RecordingContext = createContext<{
  taskId: string;
  hasRecording: boolean;
  operations: BrowserArtifactOperation[];
  open: (screenshotUrl?: string) => void;
} | null>(null);

export function RecordingText({ text, children, savedOnly }: {
  text: string;
  children?: (text: string) => ReactNode;
  savedOnly?: boolean;
}) {
  const summary = reviewScreenshots(text, { savedOnly });
  return (
    <>
      {summary.text ? (children ? children(summary.text) : summary.text) : null}
      {summary.paths.length > 0 ? <RecordingReference paths={summary.paths} /> : null}
    </>
  );
}

export function RecordingReference({ paths }: { paths: string[] }) {
  const recording = useContext(RecordingContext);
  // Only the current task's server-supplied manifest can supply media.
  // A UUID from the runner cannot be joined to a renamed archive by position.
  const prefix = `/api/tasks/${encodeURIComponent(recording?.taskId ?? "")}/browser-artifacts/file?`;
  const operations = recording?.operations ?? [];
  const screenshots = operations.filter(op => op.screenshotUrl?.startsWith(prefix));
  const matches = paths.length === 1 ? screenshots.filter(op =>
    new URLSearchParams(op.screenshotUrl?.slice(prefix.length)).get("path") === paths[0]) : [];
  const target = matches.length === 1 ? matches[0].screenshotUrl : undefined;
  return (
    <span className="recording-reference">
      {!screenshots.length ? <span>截图不可用或已过期</span> : null}
      {recording?.hasRecording ? (
        <button type="button" onClick={() => recording.open(target)}>
          <PlayCircle aria-hidden="true" size={14} />
          {target ? "在录制中查看截图" : "查看本次录制"}
        </button>
      ) : null}
    </span>
  );
}
