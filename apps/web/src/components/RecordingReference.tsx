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
  const readable = (key: "screenshotUrl" | "videoUrl") => operations.flatMap(op => {
    const url = op[key];
    if (!url?.startsWith(prefix)) return [];
    const files = new URLSearchParams(url.slice(prefix.length)).getAll("path");
    if (files.length !== 1 || !files[0].startsWith(`sessions/${op.sessionId}/`)) return [];
    return [{ url, sessionId: op.sessionId, path: files[0] }];
  });
  const images = paths.filter(path => !/\.webm$/i.test(path));
  const videos = paths.filter(path => /\.webm$/i.test(path));
  const screenshots = readable("screenshotUrl");
  const movies = readable("videoUrl");
  const matches = images.length === 1 ? screenshots.filter(item => item.path === images[0]) : [];
  const video = videos.length === 1 ? movies.find(item => item.path === videos[0]) : undefined;
  const target = matches.length === 1 && (!videos.length || video?.sessionId === matches[0].sessionId)
    ? matches[0].url : !images.length ? video?.url : undefined;
  const unresolved = (screenshots.length > 0 && images.some(path => !screenshots.some(item => item.path === path))) ||
    (movies.length > 0 && videos.some(path => !movies.some(item => item.path === path)));
  return (
    <span className="recording-reference">
      {images.length && !screenshots.length ? <span>截图不可用或已过期</span> : null}
      {videos.length && !movies.length ? <span>视频不可用或已过期</span> : null}
      {unresolved ? <span>原文件无法精确定位</span> : null}
      {recording?.hasRecording ? (
        <button type="button" onClick={() => recording.open(target)}>
          <PlayCircle aria-hidden="true" size={14} />
          {target ? (images.length ? "在录制中查看截图" : "在录制中查看视频") : "查看本次录制"}
        </button>
      ) : null}
    </span>
  );
}
