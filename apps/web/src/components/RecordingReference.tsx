import { reviewScreenshots } from "@ci-agent/shared";
import { PlayCircle } from "lucide-react";
import { createContext, useContext, type ReactNode } from "react";
import type { BrowserArtifactOperation } from "../api.ts";

export const RecordingContext = createContext<{
  taskId: string;
  hasRecording: boolean;
  operations: BrowserArtifactOperation[];
  open: (mediaUrl?: string) => void;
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
  const readable = (op: BrowserArtifactOperation, url?: string) => {
    if (!url?.startsWith(prefix)) return;
    const path = new URLSearchParams(url.slice(prefix.length)).get("path");
    return path?.startsWith(`sessions/${op.sessionId}/`) ? path : undefined;
  };
  const images = paths.filter(path => !/\.webm$/i.test(path));
  const videos = paths.filter(path => /\.webm$/i.test(path));
  const screenshots = operations.filter(op => readable(op, op.screenshotUrl));
  const movies = operations.filter(op => readable(op, op.videoUrl));
  const matches = images.length === 1 ? screenshots.filter(op => readable(op, op.screenshotUrl) === images[0]) : [];
  const video = videos.length === 1 ? movies.find(op => readable(op, op.videoUrl) === videos[0]) : undefined;
  const target = matches.length === 1 && (!videos.length || video?.sessionId === matches[0]?.sessionId)
    ? matches[0]?.screenshotUrl : !images.length ? video?.videoUrl : undefined;
  return (
    <span className="recording-reference">
      {images.length && !screenshots.length ? <span>截图不可用或已过期</span> : null}
      {videos.length && !movies.length ? <span>视频不可用或已过期</span> : null}
      {recording?.hasRecording ? (
        <button type="button" onClick={() => recording.open(target)}>
          <PlayCircle aria-hidden="true" size={14} />
          {target ? (images.length ? "在录制中查看截图" : "在录制中查看视频") : "查看本次录制"}
        </button>
      ) : null}
    </span>
  );
}
