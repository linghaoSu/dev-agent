import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ApiError, projectTestEgress, type ProjectTestEgress } from "../api.ts";
import { useActiveField } from "./GroupEditor.tsx";

const schemes = ["https", "http"] as const;
const initial = { host: "", https: true, http: false, httpsPorts: "", httpPorts: "", all: false };
type Draft = typeof initial;

function hostChange(draft: Draft, text: string): Draft {
  const match = /^(?:(https?):\/\/)?((?:\*\.)?[a-z\d.-]+)(?::(\d+))?\/?$/i.exec(text.trim());
  if (!match || (!match[1] && !match[3])) return { ...draft, host: text };
  const http = match[1]?.toLowerCase() === "http";
  return { ...initial, host: match[2]!, http, https: !http, [http ? "httpPorts" : "httpsPorts"]: match[3] ?? "" };
}

function compile(draft: Draft) {
  const host = draft.host.trim().toLowerCase();
  const wildcard = host.startsWith("*.");
  const name = wildcard ? host.slice(2) : host;
  const labels = name.split(".");
  if (host.length > 253 || labels.length < 2 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return "请填写域名或 IPv4 地址，不能单独填写 * 或包含路径、参数及凭据。";
  }
  // A wildcard is a policy prefix, not part of a browser URL.
  try {
    if (new URL("https://" + name).hostname !== name || (wildcard && /^[\d.]+$/.test(name))) {
      return "请填写完整的主机地址，IPv4 地址不支持通配符。";
    }
  } catch { return "请检查主机地址。"; }
  const enabled = schemes.filter(scheme => draft[scheme]);
  if (!enabled.length) return "请选择协议。";
  if (draft.all) {
    if (enabled.length !== 1 || /^[\d.]+$/.test(host)) return "全部端口仅适用于一个协议和指定域名。";
    return [enabled[0] + "://" + host + ":*"];
  }
  const ports = new Set<string>();
  const origins: string[] = [];
  for (const scheme of enabled) {
    const fallback = scheme === "https" ? "443" : "80";
    const raw = draft[`${scheme}Ports`].trim() || fallback;
    for (const port of new Set(raw.split(/[,，]/).map(value => value.trim()))) {
      if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return "端口须为 1–65535 的整数。";
      if (ports.has(port)) return "同一主机的 HTTP 和 HTTPS 端口不能相同。";
      ports.add(port);
      origins.push(scheme + "://" + host + (port === fallback ? "" : ":" + port));
    }
  }
  return origins;
}

export function ProjectTestEgressOrigins({ projectId, canManage }: { projectId: string; canManage: boolean }) {
  return canManage ? <Origins key={projectId} projectId={projectId} />
    : <section className="settings-section project-env"><div className="settings-label">
      <h3>测试环境出口白名单</h3><p>仅项目 Maintainer 及以上成员可查看。</p>
    </div></section>;
}

function Origins({ projectId }: { projectId: string }) {
  const active = useActiveField();
  const policy = active?.[2];
  const field = useId();
  const [list, setList] = useState<ProjectTestEgress>();
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState(initial);
  const entries = compile(hostChange(draft, draft.host));
  const change = (patch: Partial<Draft>) => { setDraft({ ...draft, ...patch }); setError(""); };
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<{ remove?: string; opener: HTMLButtonElement }>();
  const open = active?.[0] === field ? edit : undefined;
  const panel = useRef<HTMLFormElement>(null);
  const add = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let current = true;
    projectTestEgress(projectId).then(value => {
      if (current) setList(value);
    }, cause => {
      if (current) setError(problem(cause));
    });
    return () => { current = false; };
  }, [projectId, attempt]);
  useLayoutEffect(() => {
    if (!open || !policy) return;
    policy.current = { busy, dirty: draft !== initial };
    return () => { policy.current = { busy: false, dirty: false }; };
  }, [policy, open, draft, busy]);
  useLayoutEffect(() => { panel.current?.querySelector<HTMLElement>("input, button")?.focus(); }, [open]);

  function begin(opener: HTMLButtonElement, remove?: string) {
    if (open && open.remove === remove) return;
    if (!active?.[1](field)) return;
    setDraft(initial); setNotice(""); setError(""); setEdit({ opener, remove });
  }
  function close(saved = false) {
    if (policy && open) policy.current = { busy: false, dirty: false };
    active?.[1]("", undefined, true);
    setEdit(undefined); setDraft(initial); setError("");
    requestAnimationFrame(() => (saved ? add.current : open?.opener)?.focus());
  }
  async function save() {
    if (!list?.canWrite || !open || busy) return;
    const expectedOrigins = list.origins;
    let origins: string[];
    if (open.remove) {
      origins = expectedOrigins.filter(value => value !== open.remove);
    } else {
      if (typeof entries === "string") return setError(entries);
      if (entries.some(value => expectedOrigins.includes(value))) return setError("该地址已放行。");
      origins = [...expectedOrigins, ...entries];
      if (origins.length > 8) return setError("协议和端口组合总计不能超过 8 项。");
    }
    setBusy(true);
    try {
      const next = await projectTestEgress(projectId, { expectedOrigins, origins });
      if (!panel.current) return;
      setList(next); close(true); setNotice(open.remove ? "已删除地址。" : "已添加地址。");
    } catch (cause) {
      if (!panel.current) return;
      if (!(cause instanceof ApiError && cause.status === 400)) {
        close(); setList(undefined);
      }
      setError(cause instanceof ApiError && cause.status === 400 && /^[\d.]+$/.test(draft.host.trim())
        ? "该 IPv4 地址或端口未获准。请核对运维批准的测试网段及受保护地址。" : problem(cause));
    } finally { setBusy(false); }
  }

  const editor = open && <form ref={panel} className="project-setting-body" autoComplete="off"
    onSubmit={event => { event.preventDefault(); void save(); }}
    onKeyDown={event => { if (!busy && event.key === "Escape") { event.preventDefault(); close(); } }}>
    {open.remove ? <p>删除 <code>{open.remove}</code>？已启动的任务仍可能使用原配置。</p> : <>
      <label>域名或 IP<input className="agent-auth-input" value={draft.host} disabled={busy} required
        spellCheck={false} autoCapitalize="none" placeholder="*.example.test 或粘贴完整地址"
        onChange={event => change((event.nativeEvent as InputEvent).inputType === "insertText"
          ? { host: event.currentTarget.value } : hostChange(draft, event.currentTarget.value))}
        onBlur={event => {
          const text = event.currentTarget.value;
          if (text.includes(":") && !error) change(hostChange(draft, text));
        }} /></label>
      <p className="env-context">粘贴完整地址自动拆分协议、主机和端口。通配符只匹配一层子域，不能单独填写 *。</p>
      {/^\d+(?:\.\d+){3}$/.test(draft.host.trim()) && <p className="env-warning">
        IPv4 仅支持运维已批准的测试网段及指定端口。未启用时无法保存。
      </p>}
      {schemes.map(scheme => <div className="egress-protocol" key={scheme}>
        <label><input type="checkbox" checked={draft[scheme]} disabled={busy}
          onChange={event => change({ [scheme]: event.currentTarget.checked })} /> {scheme.toUpperCase()}</label>
        <input className="agent-auth-input" aria-label={scheme.toUpperCase() + " 端口"} value={draft[`${scheme}Ports`]}
          disabled={busy || !draft[scheme] || draft.all} placeholder={scheme === "http" ? "默认 80" : "默认 443"}
          onChange={event => change({ [`${scheme}Ports`]: event.currentTarget.value })} />
      </div>)}
      <label><input type="checkbox" checked={draft.all} disabled={busy}
        onChange={event => change({ all: event.currentTarget.checked })} /> 该域名的全部端口</label>
      <p className="env-context">全部端口仅限一种协议，不能与已有规则重叠。指定多个端口时用逗号分隔，如 443, 8443。每个协议和端口组合占用一个名额。</p>
      {typeof entries !== "string" ? <code>{entries.join(" · ")}</code>
        : draft.host.trim() && !error && <p className="env-context">{entries}</p>}
    </>}
    {error && <p role="alert" className="run-pref-note err">{error}</p>}
    <div className="env-actions">
      <button type="button" className="btn" disabled={busy} onClick={() => close()}>取消</button>
      <button type="submit" className={open.remove ? "btn btn-danger" : "btn btn-primary"}
        disabled={busy || (!open.remove && !draft.host.trim())}>{open.remove ? "确认删除" : "保存"}</button>
    </div>
  </form>;
  return <section className="settings-section group-settings project-env project-egress" aria-labelledby={field}>
    <div className="settings-label">
      <h3 id={field}>测试环境出口白名单</h3>
      {list && <p>{list.origins.length} / 8</p>}
      {list?.canWrite && <button type="button" ref={add} className="btn" disabled={busy || list.origins.length >= 8}
        onClick={event => begin(event.currentTarget)}>添加地址</button>}
    </div>
    {!list ? error ? <p role="alert" className="run-pref-note err">{error}
      <button type="button" className="btn" onClick={() => { setError(""); setAttempt(attempt + 1); }}>重新读取</button>
    </p> : <p role="status">正在读取白名单…</p> : <>
      <p className="env-context">仅对本项目后续命中浏览器视觉验证的原生 Codex MR 评审生效。任务内共享网络，项目代码及预览代理均能访问放行地址。</p>
      <p className="env-context">浏览器仅允许本地 127.0.0.1:4173 预览页通过 fetch 或 XHR 请求这些地址，不开放外部导航和 WebSocket。TLS 证书校验和跨域限制仍生效。</p>
      <p className="env-context">精确匹配协议和端口。HTTP 默认 80，HTTPS 默认 443。通配符仅匹配一层子域，根域需单独添加。HTTP 为明文传输，请使用独占、可信的测试地址。</p>
      {!list.canWrite && <p className="env-context">当前为只读。修改须同时具备系统管理员和项目 Maintainer 权限及 GitLab 写授权。</p>}
      <div className="group-setting-list">
        {!open?.remove && editor}
        {!list.origins.length && !editor && <p role="status">暂未放行任何测试环境地址。</p>}
        {list.origins.map(origin => <Fragment key={origin}>
          <div className="env-line"><code>{origin}</code>
            {list.canWrite && <button type="button" className="btn" disabled={busy} aria-label={"删除 " + origin}
              onClick={event => begin(event.currentTarget, origin)}>删除</button>}
          </div>
          {open?.remove === origin && editor}
        </Fragment>)}
      </div>
      {notice && <p role="status" className="run-pref-note">{notice}</p>}
    </>}
  </section>;
}

function problem(cause: unknown) {
  const status = cause instanceof ApiError ? cause.status : 0;
  if (status === 401 || status === 403) return "请检查 GitLab 授权和项目管理权限。";
  if (status === 409) return "白名单已发生变化，请重新读取后核对。";
  if (status === 400) return "地址不可用，请检查域名、端口和已有规则是否冲突。";
  return "无法确认白名单状态，请重新读取。";
}
