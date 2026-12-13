// Playwright emits UUIDs. The native archive changes both the session and
// operation names. Treat these as display references only, never file URLs.
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const screenshot = `sessions/(?:${uuid}/screenshots/${uuid}|[0-9a-f]{64}/screenshots/[0-9]+)\\.png`;
const reference = new RegExp(
  "(?<![\\w./\\\\?&=%-])" +
  "(截图已保存至任务产物[ \\t]*[：:]?[ \\t]*)?" +
  // Inline code, a Markdown image/link, or a standalone path. Leave source
  // paths (src/sessions/...), URLs and filename suffixes alone.
  "(?:`(" + screenshot + ")`|!?\\[[^\\]\\n]{0,180}\\]\\((" + screenshot + ")\\)|" +
  "(" + screenshot + ")(?![\\w/?&#=%-]|\\.\\w))" +
  "(。)?", "gi",
);

export function reviewScreenshots(source: string, { savedOnly = false } = {}): { text: string; paths: string[] } {
  const paths = new Set<string>();
  const text = source.replace(reference, (full, saved, inline, linked, bare, punctuation) => {
    if (savedOnly && !saved) return full;
    paths.add(inline ?? linked ?? bare);
    return saved ? "" : "浏览器截图" + (punctuation ?? "");
  });
  return { text: paths.size ? text.trim() : text, paths: [...paths] };
}
