import { useEffect, useRef, useState } from "react";
import { FileText, X } from "lucide-react";

import { EmptyPanel } from "./EmptyPanel.tsx";
import { LoadingPanel } from "./LoadingPanel.tsx";
import { Markdown } from "./ai-elements/markdown.tsx";
import { fetchSkillDetail, type SkillDetail, type SkillFrontmatter, type SkillSummary } from "../api.ts";

/**
 * The skills a task ran with.
 *
 * Each card used to render the raw `SKILL.md` into a `<code>` block, so it
 * opened with a literal `---` and a wall of `key: value` lines — and the
 * preview was cut at 240 characters, which usually landed inside that block,
 * before any prose describing what the skill does. The frontmatter is now
 * parsed server-side and shown as fields; the card leads with the description,
 * and the full file is one click away.
 */
export function SkillsPanel({ skills, taskId }: { skills: SkillSummary[]; taskId: string | undefined }) {
  const [openSkill, setOpenSkill] = useState<SkillSummary | null>(null);

  if (skills.length === 0) {
    return <EmptyPanel label="该任务未解析到技能。" />;
  }

  return (
    <>
      <div className="skill-list">
        {skills.map((skill) => (
          <button
            className="skill-card"
            key={skill.id}
            onClick={() => setOpenSkill(skill)}
            type="button"
          >
            <span className="skill-card-head">
              <strong>{skill.frontmatter?.name ?? skill.name}</strong>
              <span className="skill-source">{skill.source}</span>
            </span>
            {skill.frontmatter?.description ? (
              <span className="skill-description">{skill.frontmatter.description}</span>
            ) : (
              // No frontmatter at all is unusual but legitimate; show the prose
              // rather than an empty card.
              <span className="skill-description muted">{skill.bodyPreview || "（无描述）"}</span>
            )}
            <SkillBadges frontmatter={skill.frontmatter} />
          </button>
        ))}
      </div>
      {openSkill ? (
        <SkillDialog skill={openSkill} taskId={taskId} onClose={() => setOpenSkill(null)} />
      ) : null}
    </>
  );
}

function SkillBadges({ frontmatter }: { frontmatter?: SkillFrontmatter }) {
  if (!frontmatter) {
    return null;
  }
  const tools = frontmatter.allowedTools ?? [];
  const hasBadges = tools.length > 0 || frontmatter.disableModelInvocation || frontmatter.argumentHint;
  if (!hasBadges) {
    return null;
  }
  return (
    <span className="skill-badges">
      {frontmatter.disableModelInvocation ? (
        // Worth surfacing: this skill never fires on its own, so its absence
        // from a run is expected rather than a missing-skill problem.
        <span className="skill-badge manual">仅手动调用</span>
      ) : null}
      {frontmatter.argumentHint ? (
        <span className="skill-badge hint">{frontmatter.argumentHint}</span>
      ) : null}
      {tools.slice(0, 3).map((tool) => <span className="skill-badge tool" key={tool}>{tool}</span>)}
      {tools.length > 3 ? <span className="skill-badge tool">+{tools.length - 3}</span> : null}
    </span>
  );
}

function SkillDialog({
  skill,
  taskId,
  onClose,
}: {
  skill: SkillSummary;
  taskId: string | undefined;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!taskId) {
      return;
    }
    let cancelled = false;
    setDetail(null);
    setError(null);
    fetchSkillDetail(taskId, skill.id)
      .then((loaded) => {
        if (!cancelled) setDetail(loaded);
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : String(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [skill.id, taskId]);

  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    // showModal() rather than a styled div: it puts the dialog in the top
    // layer, traps Tab inside it, moves focus in, restores focus to the
    // trigger on close, and marks the rest of the page inert for assistive
    // technology. None of that is reproducible by hand without getting one of
    // the pieces subtly wrong.
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const frontmatter = detail?.frontmatter ?? skill.frontmatter;

  return (
    <dialog
      aria-label={`技能 ${skill.name}`}
      className="skill-dialog"
      // Escape fires `cancel`, which closes the element without telling React;
      // routing it through onClose keeps the two in step.
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      // A click that lands on the dialog element itself is a backdrop click —
      // its children cover everything else.
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
      ref={dialogRef}
    >
      <div className="skill-dialog-inner">
        <header className="skill-dialog-head">
          <span className="skill-dialog-title">
            <FileText aria-hidden="true" size={14} />
            <strong>{frontmatter?.name ?? skill.name}</strong>
            <span className="skill-source">{skill.source}</span>
          </span>
          <button aria-label="关闭" className="skill-dialog-close" onClick={onClose} type="button">
            <X aria-hidden="true" size={15} />
          </button>
        </header>

        {frontmatter ? <SkillFrontmatterTable frontmatter={frontmatter} /> : null}

        <div className="skill-dialog-body">
          {error ? (
            <p className="skill-dialog-error">{error}</p>
          ) : detail ? (
            // Rendered as markdown, which is what a SKILL.md actually is.
            <Markdown className="text-fg">{detail.body}</Markdown>
          ) : (
            <LoadingPanel label="正在加载技能内容…" />
          )}
        </div>

        <footer className="skill-dialog-foot">
          <span>{skill.contentHash.slice(0, 12)}</span>
          <span>{formatBytes(skill.contentBytes)}</span>
        </footer>
      </div>
    </dialog>
  );
}

function SkillFrontmatterTable({ frontmatter }: { frontmatter: SkillFrontmatter }) {
  const rows: Array<{ label: string; value: string }> = [];
  if (frontmatter.description) rows.push({ label: "描述", value: frontmatter.description });
  if (frontmatter.argumentHint) rows.push({ label: "参数", value: frontmatter.argumentHint });
  if (frontmatter.allowedTools?.length) {
    rows.push({ label: "允许工具", value: frontmatter.allowedTools.join(", ") });
  }
  if (frontmatter.disableModelInvocation !== undefined) {
    rows.push({ label: "自动调用", value: frontmatter.disableModelInvocation ? "否（仅手动）" : "是" });
  }
  // Unmodelled keys are shown too, so an unusual one is visible rather than
  // silently dropped between the file and the console.
  for (const entry of frontmatter.extra) {
    rows.push({ label: entry.key, value: entry.value });
  }

  if (rows.length === 0) {
    return null;
  }

  return (
    <dl className="skill-frontmatter">
      {rows.map((row) => (
        <div className="skill-frontmatter-row" key={row.label}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Renders nothing rather than "NaN KB" when the size is absent.
 *
 * A server older than this field still serves skills; the size is decoration
 * and its absence should read as no size, not as a broken number.
 */
function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) {
    return "";
  }
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}
