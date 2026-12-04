import { AlertTriangle, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  ApiError,
  deleteSkillPackage,
  fetchSkillPackageReferences,
  purgeSkillPackage,
  setSkillPackageDelisted,
  SkillPurgeBlockedError,
  type SkillPackageReferenceDetail,
} from "../../api.ts";
import { reservedUntil, scopeLabel } from "./model.ts";
import { useRoleLabels } from "./roles.ts";

/**
 * What the dialog acts on. A marketplace package is deleted and purged with
 * its whole registration (D18); a soft-deleted package is purged alone.
 */
export interface PackageActionTarget {
  action: "delete" | "purge" | "delist" | "relist";
  name: string;
  /** The whole marketplace registration: its name confirms a purge, its members are listed. */
  group?: { marketplaceName: string; members: string[] };
  /** Purging a package already soft-deleted (from the deleted tab). */
  alreadyDeleted?: boolean;
}

const TITLES: Record<PackageActionTarget["action"], string> = {
  delete: "删除",
  purge: "永久删除",
  delist: "下架",
  relist: "恢复上架",
};

interface Impact {
  references: Array<SkillPackageReferenceDetail & { packageName: string }>;
  hiddenCount: number;
}

/**
 * Delete, purge, delist and relist share one dialog (brief §8). Every
 * action that stops a package from loading lists the bindings it affects
 * first: those slots fall back to the generic methodology, never to the
 * layer above (the resolver takes the nearest layer's value as is).
 */
export function PackageActionDialog({
  target,
  onClose,
  onDone,
  onUnauthorized,
}: {
  target: PackageActionTarget;
  onClose: () => void;
  onDone: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const roleLabels = useRoleLabels();
  const [impact, setImpact] = useState<Impact | null>(null);
  const [impactError, setImpactError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [force, setForce] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const names = target.group?.members ?? [target.name];
  const confirmName = target.group ? target.group.marketplaceName : target.name;
  const subject = target.group ? `marketplace ${target.group.marketplaceName} 的 ${names.length} 个包` : target.name;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (target.action === "relist") return;
    let cancelled = false;
    Promise.all(names.map(async (name) => ({ name, result: await fetchSkillPackageReferences(name) })))
      .then((loaded) => {
        if (cancelled) return;
        setImpact({
          references: loaded.flatMap(({ name, result }) => result.references.map((reference) => ({ ...reference, packageName: name }))),
          hiddenCount: loaded.reduce((sum, { result }) => sum + result.hiddenCount, 0),
        });
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        if (caught instanceof ApiError && caught.status === 401) onUnauthorized();
        else setImpactError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loaded once per dialog
  }, []);

  const boundCount = (impact?.references.length ?? 0) + (impact?.hiddenCount ?? 0);
  const needsForce = target.action === "purge" && (blocked || boundCount > 0);
  const confirmed = target.action !== "purge" || typed.trim() === confirmName;
  const canSubmit = !busy && confirmed && (!needsForce || force);

  const submit = async () => {
    setBusy(true);
    setFailure(null);
    try {
      if (target.action === "delete") {
        await deleteSkillPackage(target.name, target.group ? { group: true } : {});
        onDone(`已删除 ${subject}，包名保留 30 天`);
      } else if (target.action === "purge") {
        const result = await purgeSkillPackage(target.name, typed.trim(), {
          force: needsForce && force,
          group: Boolean(target.group),
        });
        onDone(`已永久删除 ${result.purged.join("、")}，包名已释放`);
      } else {
        await setSkillPackageDelisted(target.name, target.action === "delist");
        onDone(target.action === "delist" ? `${target.name} 已下架` : `${target.name} 已恢复上架`);
      }
    } catch (caught) {
      if (caught instanceof SkillPurgeBlockedError) {
        // The server counted bindings this page could not see: ask to force.
        setBlocked(true);
        setFailure(caught.message);
      } else if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
      } else {
        setFailure(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setBusy(false);
    }
  };

  const consequence = target.action === "delete"
    ? `包名保留 30 天（至 ${reservedUntil(new Date().toISOString()).toLocaleDateString("zh-CN")}），期间任何人都不能重新登记；保留期内可在「已删除」页签永久删除以立即释放。`
    : target.action === "purge"
      ? "立即删除登记记录、各范围的引入和服务器上所有已发布版本，包名立即释放，无法恢复。"
      : target.action === "delist"
        ? "已下架的包不能被引入，技能不再加载；可随时恢复上架。"
        : "恢复后技能重新加载，绑定它的槽位恢复使用它。";

  return (
    <dialog
      aria-labelledby="skill-action-title"
      className="source-editor-dialog skill-action-dialog"
      data-testid="skill-action-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      ref={dialogRef}
    >
      <div className="modal-head">
        <div>
          <h2 id="skill-action-title">{TITLES[target.action]} {subject}？</h2>
          <p>{consequence}</p>
        </div>
        <button aria-label="关闭" className="icon-button" onClick={onClose} type="button">
          <X aria-hidden="true" size={16} />
        </button>
      </div>
      <div className="skill-action-body">
        {target.group ? (
          <p className="skill-action-note">作用于这次 marketplace 登记出的全部包：{names.join("、")}。</p>
        ) : null}
        {target.action !== "relist" ? (
          impactError ? (
            <p className="notice error" role="alert">绑定去向加载失败：{impactError}</p>
          ) : impact === null ? (
            <p className="skill-action-note">正在读取绑定去向…</p>
          ) : boundCount === 0 ? (
            <p className="skill-action-note">没有任何范围绑定{target.group ? "这些包" : "这个包"}。</p>
          ) : (
            <>
              <p className="skill-action-note">
                {target.action === "purge" ? "仍被以下绑定引用" : "以下绑定会受影响"}：这些槽位改用<strong>通用方法</strong>，<strong>不会回退到上一层</strong>；按需技能不再加载。
              </p>
              <ul className="skill-impact-list" data-testid="skill-impact-list">
                {impact.references.flatMap((reference) => [
                  ...reference.slots.map((entry) => (
                    <li key={`${reference.packageName}:${reference.scopeKind}:${reference.scopeRef ?? ""}:${entry.role}`}>
                      <span className="slot">{roleLabels[entry.role ?? ""] ?? entry.role} 槽位</span>
                      <span className="scope">{scopeLabel(reference)}{target.group ? ` · ${entry.skill}` : ""}</span>
                      <span className="after">改用通用方法</span>
                    </li>
                  )),
                  ...reference.extraSkills.map((entry) => (
                    <li key={`${reference.packageName}:${reference.scopeKind}:${reference.scopeRef ?? ""}:extra:${entry.skill}`}>
                      <span className="slot">按需技能</span>
                      <span className="scope">{scopeLabel(reference)} · {entry.skill}</span>
                      <span className="after">不再加载</span>
                    </li>
                  )),
                ])}
                {impact.hiddenCount > 0 ? (
                  <li>
                    <span className="slot">另有 {impact.hiddenCount} 处</span>
                    <span className="scope">在你无权查看的项目或 group 中</span>
                    <span className="after">同样受影响</span>
                  </li>
                ) : null}
              </ul>
            </>
          )
        ) : null}
        {target.action === "purge" ? (
          <label className="source-field">
            <span>输入{target.group ? " marketplace 名" : "包名"} <code>{confirmName}</code> 确认</span>
            <input
              aria-label={target.group ? "确认 marketplace 名" : "确认包名"}
              autoComplete="off"
              autoFocus
              className="input"
              onChange={(event) => setTyped(event.target.value)}
              value={typed}
            />
          </label>
        ) : null}
        {needsForce ? (
          <label className="skill-force-check" data-testid="skill-purge-force">
            <input checked={force} onChange={(event) => setForce(event.target.checked)} type="checkbox" />
            <span>仍然永久删除：上面这些槽位将改用通用方法，任务溯源会显示「技能包不存在或已删除」。</span>
          </label>
        ) : null}
        {failure ? (
          <p className="notice error" role="alert">
            <AlertTriangle aria-hidden="true" size={14} /> {failure}
          </p>
        ) : null}
      </div>
      <div className="modal-foot">
        <button autoFocus={target.action !== "purge"} className="btn" disabled={busy} onClick={onClose} type="button">取消</button>
        <button
          className={target.action === "relist" ? "btn btn-primary" : "btn btn-danger"}
          data-testid="skill-action-confirm"
          disabled={!canSubmit}
          onClick={() => void submit()}
          type="button"
        >
          {target.action === "delete" || target.action === "purge" ? <Trash2 aria-hidden="true" size={13} /> : null}
          {busy ? "处理中…" : target.group && target.action !== "purge" ? `${TITLES[target.action]} ${names.length} 个包` : TITLES[target.action]}
        </button>
      </div>
    </dialog>
  );
}
