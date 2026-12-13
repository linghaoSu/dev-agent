// Playwright emits UUIDs. The native archive changes both the session and
// operation names. Treat these as display references only, never file URLs.
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const archive = "[0-9a-f]{64}";
const video = "videos/session\\.webm";
const session = `sessions/(?:${uuid}|${archive})/`;
const media = `(?:screenshots/(?:${uuid}|[0-9]+)\\.png|${video})`;
const complete = new RegExp(`^sessions/(?:${uuid}/screenshots/${uuid}\\.png|${archive}/screenshots/[0-9]+\\.png|(?:${uuid}|${archive})/${video})$`, "i");
const token = `(?:${session}(?:${media})?|${media})`;
const reference = new RegExp(
  "(?<![\\w./\\\\?&=%#@\x60-])" +
  "((?:截图|视频)已保存至任务产物[ \\t]*[：:]?[ \\t]*)?" +
  // Inline code, a Markdown image/link, or a standalone path. Leave source
  // paths (src/sessions/...), URLs and filename suffixes alone.
  "(?:`(" + token + ")`|!?\\[[^\\]\\n]{0,180}\\]\\((" + token + ")\\)|" +
  "(" + token + ")(?![\\w/?&#=%\\\\-]|\\.\\w|\\.\\.))" +
  "(。)?", "gi",
);

export function reviewScreenshots(source: string, { savedOnly = false } = {}): { text: string; paths: string[] } {
  // Some reviews list a session directory once and put its media on separate
  // lines. Only join references within this message and one explicit root.
  const tokens = Array.from(source.matchAll(reference), match => match[2] ?? match[3] ?? match[4]!);
  const roots = [...new Set(tokens.filter(path => path.endsWith("/")))];
  const root = roots.length === 1 ? roots[0] : undefined;
  const relative = (path: string) => !/^sessions\//i.test(path) && roots.length > 0 &&
    (!root || complete.test(root + path));
  const split = tokens.some(relative);
  const paths = new Set<string>();
  const text = source.replace(reference, (full, saved, inline, linked, bare, punctuation) => {
    const path: string = inline ?? linked ?? bare;
    if (path.endsWith("/")) return split ? "浏览器录制" + (punctuation ?? "") : full;
    if (relative(path)) {
      // Ambiguous directories still get a recording link, never a guessed step.
      paths.add(root ? root + path : path);
    } else if (complete.test(path) && (saved || !savedOnly)) {
      paths.add(path);
    } else {
      return full;
    }
    return saved ? "" : (/\.webm$/i.test(path) ? "浏览器视频" : "浏览器截图") + (punctuation ?? "");
  });
  return { text: paths.size ? text.trim() : text, paths: [...paths] };
}
