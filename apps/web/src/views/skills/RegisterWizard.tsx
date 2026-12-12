import { AlertTriangle, ArrowLeft, Boxes, Check, Info, Package, X } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";

import {
  ApiError,
  fetchSkillBinding,
  inspectSkillSource,
  isMarketplaceRegistration,
  registerSkillPackage,
  type SkillNameStatus,
  type SkillPackageInput,
  type SkillPackageScope,
  type SkillSourceInspection,
} from "../../api.ts";
import { skillPackagePath } from "./model.ts";
import { PackageActionDialog, type PackageActionTarget } from "./PackageActionDialog.tsx";

type Kind = "git" | "npm";

/** What the address field holds, read as the user types (brief §7 step 1). */
export function detectSource(raw: string): { kind: Kind; location: string; hint?: string } | null {
  const value = raw.trim();
  if (!value) return null;
  const ssh = /^git@([^:]+):(.+)$/.exec(value);
  if (ssh) return { kind: "git", location: `https://${ssh[1]}/${ssh[2]}`, hint: "技能包只支持 https 地址，已改写为 https 形式" };
  if (/^https?:\/\/(www\.)?npmjs\.com\/package\//.test(value)) {
    return { kind: "npm", location: decodeURIComponent(value.replace(/^https?:\/\/(www\.)?npmjs\.com\/package\//, "").replace(/\/+$/, "")) };
  }
  if (/^https?:\/\//.test(value)) return { kind: "git", location: value };
  if (value.startsWith("npm:")) return { kind: "npm", location: value.slice(4) };
  if (/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(value)) return { kind: "npm", location: value };
  return { kind: "git", location: value };
}

/** Why a name cannot be registered, in words; undefined when it can. */
export function nameStatusText(status: SkillNameStatus | undefined): { tone: "ok" | "err" | "warn"; text: string } {
  if (!status) return { tone: "warn", text: "未检查" };
  switch (status.state) {
    case "available": return { tone: "ok", text: "可用" };
    case "restorable": return { tone: "ok", text: "可用（恢复这次登记之前删除的同名包）" };
    case "invalid": return { tone: "err", text: status.message };
    case "duplicate": return { tone: "err", text: "与本次另一行重名" };
    case "taken": {
      const holder = status.holder.scope === "global"
        ? "全局包"
        : status.holder.scope === "group" ? `group ${status.holder.ownerGroupPath ?? ""} 的包` : `@${status.holder.owner} 的个人包`;
      return { tone: "err", text: `已被${holder}占用` };
    }
    case "reserved":
      return { tone: "warn", text: `保留至 ${new Date(status.reservedUntil).toLocaleDateString("zh-CN")}：有人在 30 天内删除过同名包` };
  }
}

/** Who the package will belong to; inspection results depend on it. */
type Owner = { scope: SkillPackageScope; groupPath: string };

type GroupCheck = { state: "checking" } | { state: "ok" | "denied" | "error"; message: string };

/**
 * Registering a package in three steps (redesign brief §7): paste a source,
 * pick an owner, see what it holds (`POST …/sources/inspect`: marketplace or
 * single package, each plugin's skills, whether each name is free), then confirm. A marketplace registers every plugin with `skills/`
 * under one prefix, all or none, and later syncs add new plugins (D18), so
 * the prefix is what is edited, not single rows.
 */
export function RegisterWizard({ canAdmin, onUnauthorized, onRegistered }: {
  canAdmin: boolean;
  onUnauthorized: () => void;
  onRegistered: (name?: string) => void;
}) {
  const navigate = useNavigate();
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [address, setAddress] = useState("");
  const [ref, setRef] = useState("");
  const [subdir, setSubdir] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [scope, setScope] = useState<SkillPackageScope>("personal");
  const [groupPath, setGroupPath] = useState("");
  const [groupCheck, setGroupCheck] = useState<GroupCheck | null>(null);
  const [name, setName] = useState("");
  const [inspection, setInspection] = useState<SkillSourceInspection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [purge, setPurge] = useState<PackageActionTarget | null>(null);
  const detected = detectSource(address);
  const kind: Kind = detected?.kind ?? "git";

  const fail = useCallback((caught: unknown) => {
    if (!active.current) return;
    if (caught instanceof ApiError && caught.status === 401) {
      onUnauthorized();
      return;
    }
    setError(caught instanceof Error ? caught.message : String(caught));
  }, [onUnauthorized]);

  const owner: Owner = { scope, groupPath: groupPath.trim().replace(/^\/+|\/+$/g, "") };
  const ownerKeyOf = (value: Owner) => value.scope === "group" ? `group:${value.groupPath}` : value.scope;
  /** The owner the shown inspection was made for; going on needs it to match the chosen owner. */
  const [inspectedOwner, setInspectedOwner] = useState<string | null>(null);

  const sourceInput = (forOwner: Owner = owner): Omit<SkillPackageInput, "name" | "description"> => ({
    scope: forOwner.scope,
    ...(forOwner.scope === "group" ? { groupPath: forOwner.groupPath } : {}),
    kind,
    location: detected?.location ?? address.trim(),
    ...(ref.trim() ? { ref: ref.trim() } : {}),
    ...(subdir.trim() ? { subdir: subdir.trim() } : {}),
  });

  /**
   * Names and "already registered" depend on the owner (a marketplace is one
   * registration per owner), so the owner is chosen on the results step and
   * every change of it inspects again.
   */
  const inspect = async (nextName?: string, forOwner: Owner = owner) => {
    setBusy(true);
    setError(null);
    try {
      const result = await inspectSkillSource({ ...sourceInput(forOwner), ...(nextName?.trim() ? { name: nextName.trim() } : {}) });
      setInspection(result);
      setName(result.name);
      setInspectedOwner(ownerKeyOf(forOwner));
      return result;
    } catch (caught) {
      fail(caught);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const checkGroup = async (value: string) => {
    const path = value.trim().replace(/^\/+|\/+$/g, "");
    if (!path) {
      setGroupCheck(null);
      return;
    }
    setGroupCheck({ state: "checking" });
    try {
      const view = await fetchSkillBinding({ kind: "group", ref: path });
      if (!active.current) return;
      setGroupCheck(view.canManagePackages
        ? { state: "ok", message: `你是 group ${path} 的 Maintainer，可以登记` }
        : { state: "denied", message: `你在 group ${path} 不是 Maintainer，登记会被拒绝；可以改为个人包，或请该 group 的 Maintainer 登记` });
      if (view.canManagePackages && inspection) await inspect(name, { scope: "group", groupPath: path });
    } catch (caught) {
      if (!active.current) return;
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
        return;
      }
      setGroupCheck(caught instanceof ApiError && (caught.status === 403 || caught.status === 404)
        ? { state: "denied", message: `你不是 group ${path} 的成员，或该 group 不存在` }
        : { state: "error", message: caught instanceof Error ? caught.message : String(caught) });
    }
  };

  const submitSource = async (event: FormEvent) => {
    event.preventDefault();
    if (owner.scope === "group" && !owner.groupPath) {
      setError("请输入完整群组路径");
      return;
    }
    if (await inspect(name)) {
      if (owner.scope === "group") setGroupCheck({ state: "ok", message: `可以登记到群组 ${owner.groupPath}` });
      setStep(2);
    }
  };

  const chooseScope = (next: SkillPackageScope) => {
    setScope(next);
    // A group owner is inspected once its path is confirmed (checkGroup).
    if (next !== "group") void inspect(name, { scope: next, groupPath: "" });
  };

  const register = async () => {
    setBusy(true);
    setError(null);
    try {
      // Re-check under the chosen owner: availability and "already registered" depend on it.
      const fresh = await inspectSkillSource({ ...sourceInput(), name });
      if (!active.current) return;
      setInspection(fresh);
      if (!fresh.registrable) {
        setInspectedOwner(ownerKeyOf(owner));
        setError("重新检查后有包名不可用，请回到上一步修改");
        return;
      }
      // Registering publishes the first version from the same fetch: there
      // is no separate sync step before the skills can be bound.
      const created = await registerSkillPackage({ ...sourceInput(), name });
      if (!active.current) return;
      if (isMarketplaceRegistration(created)) {
        onRegistered();
        navigate("/skills", { replace: true, state: { notice: `已登记 marketplace ${created.marketplace.name}：${created.sources.map((source) => source.name).join("、")}` } });
      } else {
        onRegistered(created.name);
        navigate(skillPackagePath(created.name), { replace: true });
      }
    } catch (caught) {
      fail(caught);
    } finally {
      setBusy(false);
    }
  };

  const candidates = inspection?.packages.filter((entry) => entry.hasSkills) ?? [];
  const blocked = candidates.filter((entry) => entry.nameStatus && !["available", "restorable"].includes(entry.nameStatus.state));
  const skillCount = candidates.reduce((sum, entry) => sum + entry.skills.length, 0);
  const isMarketplace = inspection?.kind === "marketplace";

  return (
    <div className="skill-packages-view">
      <nav aria-label="位置" className="skill-crumbs">
        <ArrowLeft aria-hidden="true" size={12} />
        <Link to="/skills">技能包</Link>
        <span>/</span>
        <span className="current">登记</span>
      </nav>
      <div className="skill-wizard-head">
        <h2>登记技能包</h2>
        <p>先识别来源和包内技能，选好归属后确认。包名由来源推出，可以修改。</p>
      </div>

      {step !== 1 && <ol aria-label="登记步骤" className="skill-stepper">
        {[
          { id: 1, label: "来源", detail: detected ? `${kind} · ${detected.location}${ref ? ` @ ${ref}` : ""}` : "仓库地址或 npm 包" },
          { id: 2, label: "归属与识别结果", detail: inspection ? (isMarketplace ? `marketplace ${inspection.marketplace?.name}` : "单个技能包") : "个人 / group / 全局 · 包内有哪些技能" },
          { id: 3, label: "确认", detail: "登记并发布第一个版本" },
        ].map((entry) => (
          <li
            aria-current={step === entry.id ? "step" : undefined}
            className={step === entry.id ? "current" : step > entry.id ? "done" : undefined}
            key={entry.id}
          >
            <span className="num">{step > entry.id ? <Check aria-hidden="true" size={12} /> : entry.id}</span>
            <div>{entry.label}<small>{entry.detail}</small></div>
          </li>
        ))}
      </ol>}

      {error ? (
        <div className="notice error" role="alert">
          <AlertTriangle aria-hidden="true" size={15} />
          <span>{error}</span>
        </div>
      ) : null}

      {step === 1 ? (
        <section aria-label="登记来源">
          <form className="skill-source-form skill-register-source" onSubmit={(event) => void submitSource(event)}>
            <label className="source-field skill-wide">
              <span>Git 仓库或 npm 包</span>
              <input
                autoFocus
                className="input"
                onChange={(event) => setAddress(event.target.value)}
                placeholder="https://gitlab.example.com/team/skills.git、https://github.com/org/skills.git 或 @demo/legacy-skill-pack"
                required
                value={address}
              />
              <small>
                {detected
                  ? <>识别为 <b>{detected.kind === "npm" ? "npm 包" : "git 仓库"}</b>{detected.hint ? `；${detected.hint}：${detected.location}` : ""}。</>
                  : "本 GitLab 或 GitHub 的 https 地址（GitHub 匿名拉取，只支持公开仓库），或 npm 包名（从部署配置的 npm 源拉取，只支持公开包）。"}
              </small>
            </label>
            <label className="source-field skill-wide">
              <span>包名 <small>可留空，由来源推导</small></span>
              <input className="input" onChange={(event) => setName(event.target.value)} value={name} />
            </label>
            <label className="source-field skill-wide">
              <span>归属</span>
              <select className="input" onChange={(event) => setScope(event.target.value as SkillPackageScope)} value={scope}>
                <option value="personal">个人</option>
                <option value="group">群组</option>
                {canAdmin && <option value="global">全局</option>}
              </select>
            </label>
            {scope === "group" && (
              <label className="source-field skill-wide">
                <span>群组路径</span>
                <input className="input" onChange={(event) => { setGroupPath(event.target.value); setGroupCheck(null); }}
                  placeholder="如 demo/platform" required value={groupPath} />
              </label>
            )}
            <div className="source-field skill-wide">
              <button aria-expanded={advanced} className="text-link" onClick={() => setAdvanced((current) => !current)} type="button">
                {advanced ? "收起来源选项" : "分支、版本和子目录…"}
              </button>
            </div>
            {advanced && (
              <>
                <label className="source-field">
                  <span>{kind === "npm" ? "dist-tag 或版本" : "分支或标签"}</span>
                  <input className="input" onChange={(event) => setRef(event.target.value)} placeholder={kind === "npm" ? "latest" : "main"} value={ref} />
                </label>
                <label className="source-field">
                  <span>子目录（可选）</span>
                  <input className="input" onChange={(event) => setSubdir(event.target.value)} placeholder="例如 gitlab-helper" value={subdir} />
                  <small>留空时，marketplace 仓库按插件登记。</small>
                </label>
              </>
            )}
            <div className="skill-source-foot skill-wide">
              <button className="btn" onClick={() => navigate("/skills")} type="button">取消</button>
              <button className="btn btn-primary" disabled={busy || !detected} type="submit">{busy ? "检查中…" : "检查来源"}</button>
            </div>
          </form>
        </section>
      ) : null}

      {step === 2 && inspection ? (
        <section className="panel" aria-labelledby="skill-wizard-detect" data-testid="skill-wizard-detect">
          <div className="skill-detect-summary">
            <span className="big" id="skill-wizard-detect">
              {isMarketplace ? <Boxes aria-hidden="true" size={16} /> : <Package aria-hidden="true" size={16} />}
              {isMarketplace ? <>识别为 marketplace <code>{inspection.marketplace?.name}</code></> : "识别为单个技能包"}
            </span>
            <span className="meta">
              {isMarketplace ? `${inspection.packages.length} 个插件 · ` : ""}{skillCount} 个技能 · 版本 {inspection.fetchedVersion.slice(0, 12)}
            </span>
          </div>
          <div className="skill-owner-step" data-testid="skill-wizard-owner">
            <span className="skill-owner-step-label">归属（包名可用性与是否已登记按归属检查）</span>
            <div aria-label="归属" className="skill-scope-cards" role="radiogroup">
              {([
                ["personal", "个人", "只有你能管理。别人绑定时会锁定当时的版本。"],
                ["group", "group", "该 group 的 Maintainer 都能管理；group 内的项目无需引入即可绑定。"],
                ...(canAdmin ? [["global", "全局", "对所有项目可见，由系统管理员管理。"] as const] : []),
              ] as const).map(([value, label, hint]) => (
                <label className={scope === value ? "skill-scope-card selected" : "skill-scope-card"} key={value}>
                  <strong>
                    <input checked={scope === value} name="skill-scope" onChange={() => chooseScope(value)} type="radio" value={value} />
                    {label}
                  </strong>
                  <span>{hint}</span>
                </label>
              ))}
            </div>
            {scope === "group" ? (
              <label className="source-field skill-group-field">
                <span>group 路径</span>
                <input
                  className="input"
                  onBlur={(event) => void checkGroup(event.target.value)}
                  onChange={(event) => { setGroupPath(event.target.value); setGroupCheck(null); setInspectedOwner(null); }}
                  placeholder="如 demo/platform，需要该 group 的 Maintainer 权限"
                  required
                  value={groupPath}
                />
                {groupCheck ? (
                  <small className={groupCheck.state === "ok" ? "skill-group-check ok" : "skill-group-check"} data-testid="skill-group-check">
                    {groupCheck.state === "checking" ? "正在确认权限…" : groupCheck.message}
                  </small>
                ) : null}
              </label>
            ) : null}
          </div>
          {inspection.marketplace?.registeredAs ? (
            <div className="notice warning skill-wizard-notice">
              <AlertTriangle aria-hidden="true" size={15} />
              <span>
                这个 marketplace 已经以当前归属登记过（如 <Link to={skillPackagePath(inspection.marketplace.registeredAs)}>{inspection.marketplace.registeredAs}</Link>），请在列表中同步或改分支；在上面换个归属（例如登记给 group）可以再登记一份。
              </span>
            </div>
          ) : null}
          <div className="skill-prefix-row">
            <label className="source-field">
              <span>{isMarketplace ? "包名前缀" : "包名"}</span>
              <input
                className="input"
                onChange={(event) => setName(event.target.value)}
                pattern="[a-z0-9][a-z0-9-]{1,62}"
                value={name}
              />
              <small>{isMarketplace ? "每个插件登记为「前缀-插件名」；改前缀后点「重新检查」。整组一起登记，以后同步会自动登记新增的插件。" : "小写字母、数字和短横线，全局唯一，登记后不能改名。"}</small>
            </label>
            <button className="btn" disabled={busy || !name.trim() || name.trim() === inspection.name} onClick={() => void inspect(name)} type="button">
              {busy ? "检查中…" : "重新检查"}
            </button>
          </div>
          <div aria-hidden="true" className="skill-plugin-cols"><span /><span>{isMarketplace ? "插件" : "包"}</span><span>技能</span><span>登记为</span><span>检查</span></div>
          <ul className="skill-plugin-list">
            {inspection.packages.map((entry) => {
              const status = nameStatusText(entry.nameStatus);
              const included = entry.hasSkills;
              return (
                <li className={included ? "skill-plugin-row" : "skill-plugin-row is-off"} key={entry.plugin ?? entry.packageName ?? "single"}>
                  <span aria-label={included ? "将登记" : "不登记"} className={included ? "skill-plugin-mark on" : "skill-plugin-mark"}>
                    {included ? <Check aria-hidden="true" size={12} /> : <X aria-hidden="true" size={12} />}
                  </span>
                  <div className="skill-plugin-name">
                    <code>{entry.plugin ?? entry.packageName}</code>
                    {entry.description ? <p>{entry.description}</p> : null}
                  </div>
                  <div className="skill-plugin-skills">
                    <span className="count">{entry.skills.length} 个技能{entry.warnings.length > 0 ? ` · ${entry.warnings.length} 条警告` : ""}</span>
                    {entry.skills.map((skill) => <span className="as-alias" key={skill.name} title={skill.description ?? skill.name}>{skill.name}</span>)}
                    {entry.warnings.map((warning) => <span className="skill-name-check warn" key={warning}><AlertTriangle aria-hidden="true" size={11} />{warning}</span>)}
                  </div>
                  <code className="skill-plugin-target">{included ? entry.packageName ?? "—" : "—"}</code>
                  <div className={`skill-name-check ${included ? status.tone : "muted"}`}>
                    {!included ? (
                      <><Info aria-hidden="true" size={12} />{entry.error ?? "没有 skills/ 目录（只有共享引用），不登记，也不影响其他插件"}</>
                    ) : (
                      <>
                        {status.tone === "ok" ? <Check aria-hidden="true" size={12} /> : <AlertTriangle aria-hidden="true" size={12} />}
                        <span>
                          {status.text}
                          {entry.error ? `；校验失败：${entry.error}（仍会登记并记下错误）` : ""}
                          {entry.nameStatus?.state === "reserved" && entry.nameStatus.canPurge ? (
                            <button
                              className="text-link"
                              onClick={() => setPurge({ action: "purge", name: entry.packageName!, alreadyDeleted: true })}
                              type="button"
                            >
                              永久删除旧包以释放 →
                            </button>
                          ) : null}
                        </span>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {inspection.marketplace?.warnings.length ? (
            <ul className="skill-warn-list skill-wizard-warnings">
              {inspection.marketplace.warnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          ) : null}
          <div className="skill-wizard-foot">
            <button className="btn" onClick={() => setStep(1)} type="button"><ArrowLeft aria-hidden="true" size={13} />上一步</button>
            <span className={inspection.registrable ? "msg ok" : "msg"} role="status">
              {candidates.length === 0
                ? "没有可登记的技能：仓库根目录和 marketplace 清单里都没有 skills/<名>/SKILL.md"
                : blocked.length > 0
                  ? `将登记 ${candidates.length} 个包 · ${skillCount} 个技能；${blocked.length} 个包名不可用（${blocked.map((entry) => entry.packageName).join("、")}），${isMarketplace ? "换个前缀" : "换个名字"}后重新检查`
                  : inspection.marketplace?.registeredAs
                    ? "已经登记过，不能重复登记"
                    : `将登记 ${candidates.length} 个包 · ${skillCount} 个技能`}
            </span>
            <button
              className="btn btn-primary"
              disabled={!inspection.registrable || busy || inspectedOwner !== ownerKeyOf(owner)}
              onClick={() => setStep(3)}
              title={inspectedOwner !== ownerKeyOf(owner) ? "归属变了，等待按新归属重新检查" : undefined}
              type="button"
            >
              下一步：确认
            </button>
          </div>
        </section>
      ) : null}

      {step === 3 && inspection ? (
        <section className="panel" aria-labelledby="skill-wizard-owner">
          <div className="panel-head"><h2 id="skill-wizard-owner">确认</h2></div>
          <div className="skill-owner-step">
            <p className="skill-settings-note">登记时就会拉取并发布第一个版本，完成后即可在槽位技能里选择；某个插件发布失败时会登记并记下错误，修好后点「同步」即可。</p>
          </div>
          <div className="skill-wizard-foot">
            <button className="btn" onClick={() => setStep(2)} type="button"><ArrowLeft aria-hidden="true" size={13} />上一步</button>
            <span className="msg ok">
              将登记 {candidates.length} 个包 · {skillCount} 个技能 · 归属 {scope === "group" ? `group ${groupPath || "…"}` : scope === "global" ? "全局" : "个人"}
            </span>
            <button
              className="btn btn-primary"
              disabled={busy || inspectedOwner !== ownerKeyOf(owner)}
              onClick={() => void register()}
              type="button"
            >
              {busy ? "登记中…" : "登记"}
            </button>
          </div>
        </section>
      ) : null}

      {purge ? (
        <PackageActionDialog
          onClose={() => setPurge(null)}
          onDone={() => {
            setPurge(null);
            void inspect(name);
          }}
          onUnauthorized={onUnauthorized}
          target={purge}
        />
      ) : null}
    </div>
  );
}
