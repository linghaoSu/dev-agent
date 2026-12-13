// Playwright emits UUIDs. Native archiving changes both the session and
// operation names. Display references never supply a file URL.
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const archive = "[0-9a-f]{64}";
const id = `(?:${uuid}|${archive})`;
const video = "videos/session\\.webm";
const session = `sessions/${id}/`;
const media = `(?:screenshots/(?:${uuid}|[0-9]+)\\.png|${video})`;
const complete = new RegExp(`^sessions/(?:${uuid}/screenshots/${uuid}\\.png|${archive}/screenshots/[0-9]+\\.png|${id}/${video})$`, "i");
const relative = new RegExp(`^(?:screenshots/${uuid}\\.png|${video})$`, "i");
const token = `(?:${session}(?:${media})?|${media})`;
const boundary = "(?<![\\w./\\\\?&=%#@\x60-])";
const end = "(?![\\w/?&#=%\\\\-]|\\.\\w|\\.\\.)";
const sessionLabel = new RegExp(
  boundary + "(会话|session)(?:[ \\t_-]*(?:id|编号|标识))?[ \\t]*[：:=]?[ \\t]*" +
  "[`‘’“”'\"]{0,2}(" + id + ")" + end + "[`‘’“”'\"]{0,2}", "gi",
);
const reference = new RegExp(
  boundary + "((?:截图|视频)已保存至任务产物[ \\t]*[：:]?[ \\t]*)?" +
  // Match inline code, a Markdown image/link, or a standalone path. Preserve
  // repository paths, URLs and filename suffixes.
  "(?:`{1,2}[ \\t]*(" + token + ")[ \\t]*`{1,2}|!?\\[[^\\]\\n]{0,180}\\]\\((" + token + ")\\)|" +
  "(" + token + ")" + end + ")(。)?", "gi",
);

export function reviewScreenshots(source: string, { savedOnly = false } = {}): { text: string; paths: string[] } {
  if (!/(?:sessions|screenshots|videos)\//i.test(source)) return { text: source, paths: [] };

  // Prose, structured summaries and assistant messages can render separately.
  // A named session applies only within its own block. Never borrow a session
  // from another block, the currently selected tab, or a matching basename.
  const tokens = Array.from(source.matchAll(reference), match => match[2] ?? match[3] ?? match[4]!);
  const roots = new Set(tokens.filter(path => path.endsWith("/")));
  for (const [, , sessionId] of source.matchAll(sessionLabel)) roots.add(`sessions/${sessionId}/`);
  const declared = roots.size === 1 ? [...roots][0] : undefined;
  const conflict = roots.size > 1 || (declared && tokens.some(path => complete.test(path) && !path.startsWith(declared)));
  const root = conflict ? undefined : declared;
  const context = source.replace(reference, "");
  const mediaOnly = /^[\s\p{P}\p{S}]*$/u.test(context);
  const described = /截图|录制|录像|录屏|视频|产物|回放|点击[前后]|\b(?:screenshots?|recording|video|artifacts?)\b/i.test(context);
  const hasArchive = [...roots].some(dir => /^sessions\/[0-9a-f]{64}\/$/i.test(dir));
  const allowRelative = roots.size > 0 || mediaOnly || described || (!savedOnly && !/sessions\//i.test(context));
  // An unscoped numbered PNG is indistinguishable from a repository image.
  const isEvidence = (path: string) => (allowRelative && relative.test(path)) ||
    (hasArchive && /^screenshots\/[0-9]+\.png$/i.test(path));
  const split = tokens.some(isEvidence);
  const paths = new Set<string>();
  const text = source.replace(reference, (full, saved, inline, linked, bare, punctuation) => {
    const path: string = inline ?? linked ?? bare;
    if (path.endsWith("/")) {
      return split || (tokens.length === 1 && (mediaOnly || described)) ? "浏览器录制" + (punctuation ?? "") : full;
    }
    if (isEvidence(path)) {
      paths.add(root && complete.test(root + path) ? root + path : path);
    } else if (complete.test(path) && (saved || !savedOnly)) {
      paths.add(conflict ? path.replace(/^sessions\/[^/]+\//i, "") : path);
    } else {
      return full;
    }
    return saved ? "" : (/\.webm$/i.test(path) ? "浏览器视频" : "浏览器截图") + (punctuation ?? "");
  });
  const rendered = split ? text.replace(sessionLabel, "$1") : text;
  return { text: paths.size ? rendered.trim() : rendered, paths: [...paths] };
}
