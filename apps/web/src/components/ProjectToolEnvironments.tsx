import { Plus } from "lucide-react";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "../api.ts";
import { projectToolSettings, toolPreferences, type ToolSettings, type ToolUpdate } from "../project-tool-settings.ts";
import { useActiveField, useGroupField } from "./GroupEditor.tsx";
import { useTaskMessages } from "./task-i18n.ts";

const GiB = 1024 ** 3;
type Editor = { kind: "environment"; name?: string; candidate?: string } | { kind: "policy" } | { kind: "scan" };
type OpenEditor = Editor & { opener: HTMLButtonElement };
type Copy = (zh: string, en: string) => string;

export function ProjectToolEnvironments({ projectId, canManage }: { projectId: string; canManage: boolean }) {
  const english = useTaskMessages().locale === "en";
  const t: Copy = (zh, en) => english ? en : zh;
  return canManage ? <Environments key={projectId} projectId={projectId} t={t} />
    : <section className="settings-section project-env"><div className="settings-label">
      <h3>{t("项目工具环境", "Project tool environments")}</h3>
      <p>{t("仅项目 Maintainer 及以上成员可查看。", "Only project Maintainers and Owners can view these settings.")}</p>
    </div></section>;
}

function Environments({ projectId, t }: { projectId: string; t: Copy }) {
  const local = useGroupField();
  const [current, select, guard] = useActiveField() ?? local;
  const id = useId();
  const [settings, setSettings] = useState<ToolSettings>();
  const [attempt, setAttempt] = useState(0);
  const [editor, setEditor] = useState<OpenEditor>();
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState("");
  const panel = useRef<HTMLFormElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const open = current === id ? editor : undefined;

  useEffect(() => {
    const controller = new AbortController();
    void projectToolSettings(projectId, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setSettings(data);
    }, cause => {
      if (!controller.signal.aborted) setError(problem(cause));
    });
    return () => controller.abort();
  }, [projectId, attempt]);
  useLayoutEffect(() => {
    if (!open) return;
    guard.current = { dirty, busy };
    return () => { guard.current = { dirty: false, busy: false }; };
  }, [guard, open, dirty, busy]);
  useLayoutEffect(() => { panel.current?.querySelector<HTMLElement>("input, textarea")?.focus(); }, [open]);

  function problem(cause: unknown) {
    const status = cause instanceof ApiError ? cause.status : 0;
    if (status === 401 || status === 403) return t("请检查 GitLab 授权和项目管理权限。", "Check your GitLab authorization and Maintainer access.");
    if (status === 409) return t("其他成员已更新配置，请重新读取后核对。", "The settings have changed. Reload and review them before saving.");
    if (status === 400) return t("请检查镜像格式、凭证范围和平台上限。", "Check the image reference, credential scope and platform limits.");
    return t("无法确认项目工具环境的状态，请重新读取。", "Could not verify the tool settings. Reload to check their status.");
  }
  function begin(opener: HTMLButtonElement, target: Editor) {
    if (open?.opener === opener || !select(id)) return;
    setEditor({ ...target, opener });
    setDirty(false); setError(undefined); setNotice("");
  }
  function close(discard = false) {
    if (!select("", undefined, discard)) return;
    setEditor(undefined); setDirty(false); setError(undefined);
    requestAnimationFrame(() => (open?.opener.isConnected ? open.opener : add.current)?.focus());
  }
  function reload() {
    if (open && !select("")) return;
    setSettings(undefined); setEditor(undefined); setError(undefined); setNotice(""); setAttempt(value => value + 1);
  }
  async function submit(remove = false) {
    if (!open || !settings?.canWrite || busy || !panel.current) return;
    const data = new FormData(panel.current);
    const text = (name: string) => String(data.get(name) ?? "");
    const update: ToolUpdate = { ...settings };
    let commitSha: string | undefined;
    if (open.kind === "scan") {
      commitSha = text("commitSha").trim().toLowerCase();
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commitSha)) {
        return setError(t("请输入完整的提交 SHA。", "Enter a full commit SHA."));
      }
    } else if (open.kind === "policy") {
      const tools = toolPreferences(text("tools"));
      if (!tools) return setError(t("每行填写一组命令名=版本，命令名不能重复，最多 64 组。",
        "Enter one command=version per line, with up to 64 unique commands."));
      update.tools = tools;
      update.maxBytes = Math.round(Number(text("capacity")) * GiB);
      update.idleDays = Number(text("idleDays"));
      if (update.maxBytes < 1 || update.maxBytes > settings.limits.maxBytes ||
          update.idleDays < 1 || update.idleDays > settings.limits.maxIdleDays || !Number.isInteger(update.idleDays)) {
        return setError(t("请在平台限额内填写容量和闲置天数。", "Choose a capacity and idle period within the platform limits."));
      }
    } else {
      const previous = open.name;
      const name = text("name").trim();
      if (previous && previous === settings.defaultEnvironment) update.defaultEnvironment = undefined;
      if (remove) {
        if (!previous || !window.confirm(t("移除环境 " + previous + "？后续任务将无法使用它。",
          "Remove " + previous + " from future tasks?"))) return;
        update.environments = settings.environments.filter(item => item.name !== previous);
      } else {
        if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name) || settings.environments.some(item => item.name !== previous && item.name === name)) {
          return setError(t("请用小写字母开头，后接小写字母、数字、下划线或短横线。名称须唯一，最多 32 个字符。",
            "Use a unique name of up to 32 lowercase letters, digits, underscores or hyphens. Start with a letter."));
        }
        const image = text("image").trim(), prewarm = text("prewarm"), initialize = text("initialize");
        if (!image || /\s|:\/\//.test(image)) return setError(t("请填写镜像名称，不含 URL 协议和空格。", "Enter an image reference without a URL scheme or spaces."));
        if ([prewarm, initialize].some(script => new TextEncoder().encode(script).length > 16 * 1024)) {
          return setError(t("每段脚本最多 16 KiB。", "Each script may contain up to 16 KiB."));
        }
        const environment = { name, image, prewarm, initialize, pullCredentialId: text("pullCredentialId") || undefined };
        update.environments = previous ? settings.environments.map(item => item.name === previous ? environment : item)
          : [...settings.environments, environment];
        if (data.has("makeDefault")) update.defaultEnvironment = name;
      }
    }
    setBusy(true); setError(undefined);
    try {
      const next = await projectToolSettings(projectId, commitSha ? { commitSha } : { update });
      if (!panel.current) return;
      setSettings(next);
      guard.current = { busy: false, dirty: false };
      close(true);
      if (!commitSha) setNotice(remove ? t("已移除环境。", "Environment removed.") : t("已保存项目工具设置。", "Project tool settings saved."));
    } catch (cause) {
      if (!panel.current) return;
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        guard.current = { busy: false, dirty: false };
        close(true); setSettings(undefined);
      }
      setError(problem(cause));
    } finally { setBusy(false); }
  }

  const original = open?.kind === "environment" ? settings?.environments.find(item => item.name === open.name) : undefined;
  const candidate = open?.kind === "environment" ? open.candidate : undefined;
  const full = (settings?.environments.length ?? 0) >= 32;
  const feedback = error && <p role="alert" className="run-pref-note err">{error}
    <button type="button" className="btn" onClick={reload}>{t("重新读取", "Reload")}</button>
  </p>;
  const versions = Object.entries(settings?.tools ?? {}).map(([command, version]) => command + "=" + version);
  const form = open && settings && <form ref={panel} key={open.kind + (original?.name ?? candidate ?? "")}
    className="project-setting-body" autoComplete="off" onChange={() => { setDirty(true); setError(undefined); }}
    onSubmit={event => { event.preventDefault(); void submit(); }}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); close(); } }}>
    <fieldset disabled={busy}>
      {open.kind === "environment" ? <EnvironmentFields settings={settings} previous={original} candidate={candidate} t={t} />
        : open.kind === "scan" ? <label>{t("提交 SHA", "Commit SHA")}
          <input name="commitSha" className="agent-auth-input" required placeholder={t("完整提交 SHA", "Full commit SHA")} spellCheck={false} />
        </label> : <>
          <label>{t("指定工具版本，每行一个", "Pinned versions, one per line")}
            <textarea name="tools" className="agent-auth-input" rows={3} spellCheck={false} defaultValue={versions.join("\n")} placeholder="helm=3.16.1" />
          </label>
          <div className="env-fields">
            <label>{t("每端容量上限（GiB）", "Capacity per backend (GiB)")}
              <input className="agent-auth-input" type="number" name="capacity" required step="any" min={1 / GiB}
                max={settings.limits.maxBytes / GiB} defaultValue={settings.maxBytes / GiB} />
              <small>{t("平台上限 ", "Platform limit ")}{settings.limits.maxBytes / GiB} GiB</small>
            </label>
            <label>{t("闲置期限（天）", "Idle period (days)")}
              <input className="agent-auth-input" type="number" name="idleDays" required min={1}
                max={settings.limits.maxIdleDays} defaultValue={settings.idleDays} />
              <small>{t("平台上限 ", "Platform limit ")}{settings.limits.maxIdleDays}{t(" 天", " days")}</small>
            </label>
          </div>
        </>}
      {feedback}
      <div className="env-actions">
        {original && <button type="button" className="danger-button" onClick={() => void submit(true)}>{t("移除环境", "Remove environment")}</button>}
        <button type="button" className="btn" onClick={() => close(true)}>{t("取消", "Cancel")}</button>
        <button type="submit" className="btn btn-primary">{busy ? t("处理中…", "Working…") : open.kind === "policy"
          ? t("保存策略", "Save policy") : open.kind === "scan" ? t("识别镜像", "Find images") : t("保存环境", "Save environment")}</button>
      </div>
    </fieldset>
  </form>;

  return <section className="settings-section project-env project-tools" aria-labelledby={id}>
    <div className="settings-label">
      <h3 id={id}>{t("项目工具环境", "Project tool environments")}</h3>
      {settings?.canWrite && <button type="button" className="btn" ref={add} disabled={busy || full}
        onClick={event => begin(event.currentTarget, { kind: "environment" })}>
        <Plus size={15} aria-hidden="true" />{t("添加环境", "Add environment")}
      </button>}
    </div>
    {!settings ? feedback || <p role="status">{t("正在读取工具环境…", "Loading environments…")}</p> : <>
      <p className="env-context">{t("评审、规划和实施任务首次调用时启动，任务结束后关闭。问答和交互式终端不使用工具环境。",
        "Review, planning and implementation tasks start an environment on first use and close it at task end. Questions and interactive terminals run separately.")}</p>
      {!settings.canWrite && <p className="env-context">{t("当前为只读。修改需要 GitLab 写授权。", "Read only. Editing requires GitLab write access.")}</p>}
      {full && <p className="env-context">{t("已达到 32 个环境的上限。", "This project has reached the limit of 32 environments.")}</p>}
      {notice && <p role="status" className="run-pref-note">{notice}</p>}
      <div className="group-setting-list">
        {open?.kind === "environment" && !original && !candidate && form}
        {!settings.environments.length && (candidate || open?.kind !== "environment") &&
          <p role="status">{t("尚未配置环境。可手动添加，或确认下方的 CI 镜像。", "Add an environment or confirm a CI image below.")}</p>}
        {settings.environments.map(row => <Fragment key={row.name}>
          <div className="env-line" data-editing={row === original}>
            <div><code>{row.name}</code>{row.name === settings.defaultEnvironment && <small>{t("默认环境", "Default")}</small>}</div>
            <code>{row.image}</code>
            <span>{row.pullCredentialId ? t("只读凭证 · ", "Pull only · ") + row.pullCredentialId : t("无需凭证", "Anonymous")}</span>
            {settings.canWrite && <button type="button" className="btn" disabled={busy} aria-label={t("编辑 ", "Edit ") + row.name}
              onClick={event => begin(event.currentTarget, { kind: "environment", name: row.name })}>{t("编辑", "Edit")}</button>}
          </div>
          {row === original && form}
        </Fragment>)}
      </div>
      <div className="settings-label">
        <h4>{t("GitLab CI 发现的镜像", "Images from GitLab CI")}</h4>
        {settings.canWrite && <button type="button" className="text-button" disabled={busy}
          onClick={event => begin(event.currentTarget, { kind: "scan" })}>{t("按提交识别", "Scan a commit")}</button>}
      </div>
      <p className="env-context">
        {settings.commitSha && <>{t("来自提交 ", "From commit ")}<code title={settings.commitSha}>{settings.commitSha.slice(0, 8)}</code>{t("。", ". ")}</>}
        {t("仅已确认的镜像可用，手动设置优先。", "Only confirmed images can run. Manual settings take priority.")}
      </p>
      {settings.discovery === "unavailable" && <p role="status" className="env-warning">{t("本次读取 CI 配置失败，保留上次识别结果。",
        "Could not read the CI configuration. Previous results are retained.")}</p>}
      {settings.discovery === "unresolved" && <p role="status" className="env-warning">{t("部分镜像无法解析，可手动添加。",
        "Some images could not be resolved. Add them manually.")}</p>}
      <div className="group-setting-list">
        {open?.kind === "scan" && form}
        {!settings.candidates.length && <p role="status">{t("暂无待确认镜像。", "No images await confirmation.")}</p>}
        {settings.candidates.map(row => <Fragment key={row.image}>
          <div className="env-line" data-editing={row.image === candidate}>
            <div>{row.isDefault ? t("CI 默认镜像", "CI default") : row.jobs.join(", ")}</div>
            <code>{row.image}</code>
            <span className="tool-pending">{t("等待 Maintainer 确认", "Awaiting Maintainer")}</span>
            {settings.canWrite && <button type="button" className="btn" disabled={busy || full} aria-label={t("配置 ", "Configure ") + row.image}
              onClick={event => begin(event.currentTarget, { kind: "environment", candidate: row.image })}>{t("配置", "Configure")}</button>}
          </div>
          {row.image === candidate && form}
        </Fragment>)}
      </div>
      <div className="settings-label">
        <h4>{t("工具版本与缓存", "Tool versions and cache")}</h4>
        {settings.canWrite && <button type="button" className="btn" disabled={busy}
          onClick={event => begin(event.currentTarget, { kind: "policy" })}>{t("编辑策略", "Edit policy")}</button>}
      </div>
      <p className="env-context">{t("同项目、同环境的任务可复用安装结果。Docker 和 Substrate 分别计量，超限时先清理最久未用的版本，保留在用版本。",
        "Tasks can reuse installations in the same project environment. Docker and Substrate have separate quotas. Cleanup removes the least recently used versions first and keeps active versions.")}</p>
      <div className="group-setting-list">
        <div className="env-line tool-limits">
          <div>{t("指定版本 ", "Versions ")}<code>{versions.join(", ") || t("由 Agent 选择", "Agent selects")}</code></div>
          <div>{t("每端容量 ", "Per backend ")}<strong>{settings.maxBytes / GiB} GiB</strong></div>
          <div>{t("闲置期限 ", "Idle period ")}<strong>{settings.idleDays}{t(" 天", " days")}</strong></div>
        </div>
        {open?.kind === "policy" && form}
      </div>
    </>}
  </section>;
}

function EnvironmentFields({ settings, previous, candidate, t }: {
  settings: ToolSettings; previous?: ToolSettings["environments"][number]; candidate?: string; t: Copy;
}) {
  const pull = previous?.pullCredentialId;
  return <>
    <div className="env-fields">
      <label>{t("名称", "Name")}<input className="agent-auth-input" name="name" required maxLength={32} spellCheck={false}
        defaultValue={previous?.name} placeholder="go" /></label>
      <label>{t("镜像", "Image")}<input className="agent-auth-input" name="image" required maxLength={512} spellCheck={false}
        defaultValue={previous?.image ?? candidate} placeholder="registry.example.org/ci/go:1.24" /></label>
    </div>
    <div className="env-fields">
      <label>{t("只读拉取凭证", "Pull-only credential")}
        <select className="agent-auth-input" name="pullCredentialId" defaultValue={pull ?? ""}>
          <option value="">{t("无需凭证", "Anonymous")}</option>
          {pull && !settings.pullCredentials.some(item => item.id === pull) &&
            <option value={pull}>{pull}{t("（不可用，请重新选择）", " (unavailable, choose another)")}</option>}
          {settings.pullCredentials.map(item => <option key={item.id} value={item.id}>{item.id} · {item.repositoryPrefix}</option>)}
        </select>
      </label>
      <div>
        <label><input type="checkbox" name="makeDefault" defaultChecked={!!previous && previous.name === settings.defaultEnvironment} />
          {t("设为项目默认环境", "Set as the project default")}</label>
        <small>{t("使用标签时，新任务跟随标签更新。", "New tasks follow updates to the image tag.")}</small>
      </div>
    </div>
    <div className="env-fields">
      <label>{t("工具预热", "Prewarm tools")}
        <textarea className="agent-auth-input" name="prewarm" rows={3} spellCheck={false} defaultValue={previous?.prewarm} />
        <small>{t("不挂载项目源码，保留安装结果。请勿写入凭证。", "Runs without source files. Installations persist. Keep credentials out of scripts.")}</small>
      </label>
      <label>{t("项目初始化", "Initialize the project")}
        <textarea className="agent-auth-input" name="initialize" rows={3} spellCheck={false} defaultValue={previous?.initialize} />
        <small>{t("每个任务首次使用时执行，依赖仅留在当前任务。", "Runs on first use in each task. Dependencies stay in that task.")}</small>
      </label>
    </div>
  </>;
}
