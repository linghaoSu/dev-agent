import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { ApiError, changeProjectEnvironment, fetchProjectEnvironmentNames, type EnvironmentChange } from "../api.ts";
import { useActiveField } from "./GroupEditor.tsx";

type Edit = { name: string; action: EnvironmentChange["action"]; opener: HTMLButtonElement };

export function ProjectEnvironmentVariables({ projectId, canManage }: { projectId: string; canManage: boolean }) {
  return canManage ? <Variables key={projectId} projectId={projectId} />
    : <section className="settings-section project-env"><div className="settings-label">
      <h3>项目环境变量</h3><p>仅项目 Maintainer 及以上成员可管理变量。</p>
    </div></section>;
}

function Variables({ projectId }: { projectId: string }) {
  const active = useActiveField();
  const field = useId();
  const [names, setNames] = useState<string[]>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [edit, setEdit] = useState<Edit>();
  const [busy, setBusy] = useState(false);
  const [empty, setEmpty] = useState(false);
  const [dirty, setDirty] = useState(false);
  const open = edit && active?.[0] === field ? edit : undefined;
  const panel = useRef<HTMLFormElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const key = useRef<HTMLInputElement>(null);
  const value = useRef<HTMLInputElement>(null);
  const [pasted, setPasted] = useState(false);
  const multiline = useRef<string | undefined>(undefined);
  const policy = active?.[2];

  useLayoutEffect(() => {
    if (!open || !policy) return;
    policy.current = { busy, dirty };
    return () => { policy.current = { busy: false, dirty: false }; };
  }, [policy, open, dirty, busy]);
  useLayoutEffect(() => {
    multiline.current = undefined;
    if (!open) return;
    (open.action === "create" ? key.current : open.action === "replace" ? value.current : panel.current?.querySelector("button"))?.focus();
  }, [open]);

  useEffect(() => {
    let current = true;
    fetchProjectEnvironmentNames(projectId).then(data => {
      if (current) setNames(data);
    }, cause => {
      if (current) setError(problem(cause));
    });
    return () => { current = false; };
  }, [projectId, retry]);

  function begin(opener: HTMLButtonElement, action: Edit["action"], name = "") {
    if (open?.action === action && open.name === name) return;
    if (!active?.[1](field)) return;
    multiline.current = undefined;
    setPasted(false); setNotice(""); setError(""); setEmpty(false); setDirty(false);
    setEdit({ opener, action, name });
  }
  function close(deleted = false) {
    if (policy && active?.[0] === field) policy.current = { busy: false, dirty: false };
    if (!active?.[1]("", undefined, true)) return;
    multiline.current = undefined; setPasted(false);
    setEdit(undefined);
    setError("");
    const target = deleted ? add.current : open?.opener;
    requestAnimationFrame(() => { if (target?.isConnected) target.focus(); });
  }

  async function submit() {
    if (!names || !open || busy) return;
    const name = open.name || key.current?.value || "";
    if (open.action === "create" && names.some(existing => existing.toUpperCase() === name.toUpperCase())) {
      setError("名称已存在。请在对应行替换值。");
      return;
    }
    const next = empty ? "" : multiline.current ?? value.current?.value ?? "";
    if (new TextEncoder().encode(next).byteLength > 4096) return setError("值不能超过 4096 字节。");
    setBusy(true);
    try {
      await changeProjectEnvironment(projectId, name, open.action === "delete" ? { action: "delete" } : { action: open.action, value: next });
      if (!panel.current) return;
      close(open.action === "delete");
      setNames(open.action === "delete" ? names.filter(item => item !== name) : open.action === "create" ? [...names, name].sort() : names);
      setNotice((open.action === "delete" ? "已删除 " : "已保存 ") + name + "。");
    } catch (cause) {
      if (!panel.current) return;
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        close();
        setNames(undefined);
      }
      setError(problem(cause));
    } finally { setBusy(false); }
  }

  const editor = open && <form className="project-setting-body" ref={panel} autoComplete="off" key={open.action + open.name}
    onChange={() => { setDirty(true); setError(""); }}
    onSubmit={event => { event.preventDefault(); void submit(); }}
    onKeyDown={event => { if (event.key === "Escape" && !busy) { event.preventDefault(); close(); } }}>
    {open.action === "delete" ? <div>删除 <code>{open.name}</code>？已运行的任务仍可能持有原值。</div> : <>
      <div className="env-fields">
        <label>名称<input className="agent-auth-input" ref={key} type="text" defaultValue={open.name}
          required pattern="[A-Za-z_][A-Za-z0-9_]{0,63}" spellCheck={false} autoCapitalize="none" disabled={busy} readOnly={Boolean(open.name)} /></label>
        <label>值<input className="agent-auth-input" ref={value} type="password" placeholder="输入新值"
          required autoComplete="new-password" disabled={busy || empty} readOnly={pasted}
          onPaste={event => {
            if (pasted) return;
            const text = event.clipboardData.getData("text/plain");
            if (!/[\r\n]/.test(text)) return;
            // Password inputs silently strip line breaks. Treat multiline pastes as a single replacement.
            event.preventDefault();
            multiline.current = text;
            event.currentTarget.value = "••••••••";
            setPasted(true);
            setDirty(true); setError("");
          }} /></label>
      </div>
      <div className="project-prompt-actions">
        {pasted && <span>已整段粘贴多行值。<button className="btn" type="button" disabled={busy} onClick={() => {
          multiline.current = undefined; setPasted(false); if (value.current) value.current.value = ""; value.current?.focus();
        }}>重新输入</button></span>}
        <span>名称含 1–64 个英文字母、数字或下划线，首位不能为数字。</span>
        <label><input type="checkbox" disabled={busy} checked={empty}
          onChange={event => { multiline.current = undefined; setPasted(false); if (value.current) value.current.value = ""; setEmpty(event.currentTarget.checked); }} /> 设为空值</label>
      </div>
    </>}
    {error && <p role="alert" className="run-pref-note err">{error}</p>}
    <div className="env-actions">
      <button className="btn" type="button" onClick={() => close()} disabled={busy}>取消</button>
      <button className={open.action === "delete" ? "btn btn-danger" : "btn btn-primary"} disabled={busy} type="submit">
        {open.action === "delete" ? "确认删除" : open.action === "replace" ? "保存新值" : "保存"}
      </button>
    </div>
  </form>;
  return <section className="settings-section group-settings project-env" aria-labelledby={field}>
    <div className="settings-label">
      <h3 id={field}>项目环境变量</h3>
      {names && <><p>{names.length} / 32</p><button className="btn" type="button" ref={add}
        disabled={busy || names.length >= 32} onClick={e => begin(e.currentTarget, "create")}>添加变量</button></>}
    </div>
    {!names ? error ? <p className="run-pref-note err" role="alert">{error}
      <button className="btn" type="button" onClick={() => { setError(""); setRetry(retry+1); }}>重试</button>
    </p> : <p role="status">正在读取变量名称…</p> : <>
      <p className="env-warning">容器命令、项目代码和 MR 提交的代码都能读取这些值。请仅使用权限受限的测试凭据，不要放入生产密钥。短于 12 字符、转码后的值和截图录像内容可能外泄。</p>
      <p className="env-context">后续任务生效。适用于本项目的原生 Codex MR 指派评审、/review 和更新重审。值保存后无法查看。
        在项目指令中写 <code>$NAME</code> 或 <code>{"${NAME}"}</code>，由容器内的命令读取。</p>
      <div className="group-setting-list">
        {open?.action === "create" && editor}
        {names.length === 0 && !editor && <p role="status">暂无环境变量。</p>}
        {names.length > 0 && <div className="env-line env-head"><span>名称</span><span>值</span><span>操作</span></div>}
        {names.map(name => <Fragment key={name}>
          <div className="env-line"><code>{name}</code><span>已保存 · 不回显</span>
            <div className="env-actions">
              <button className="btn" type="button" aria-label={"替换 "+name} disabled={busy}
                onClick={e=>begin(e.currentTarget,"replace",name)}>替换</button>
              <button className="btn" type="button" aria-label={"删除 "+name} disabled={busy}
                onClick={e=>begin(e.currentTarget,"delete",name)}>删除</button>
            </div>
          </div>
          {open?.name === name && editor}
        </Fragment>)}
      </div>
      {notice && <p role="status" className="run-pref-note">{notice}</p>}
    </>}
  </section>;
}

function problem(cause: unknown) {
  const code = cause instanceof ApiError ? cause.status : 0;
  if (code === 401 || code === 403) return "需要项目 Maintainer 权限及有效的 GitLab 授权。";
  if (code === 400) return "请检查变量名称、保留名称和容量限制。";
  if (code === 409 || code === 412) return "变量已发生变化，请刷新项目后核对。";
  return "无法确认变量状态，请稍后重试。";
}

