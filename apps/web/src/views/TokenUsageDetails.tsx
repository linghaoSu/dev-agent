import { useEffect, useRef, useState } from "react";
import {
  fetchTokenUsageExport, fetchTokenUsageTask,
  type TokenUsageDashboard, type TokenUsageRange, type TokenUsageTaskEvidence,
} from "../api.ts";
import { credentialSourceLabel, taskStatusLabel } from "../task-status.ts";

export function UsageExportButton({ displayed, projectId, dates }: {
  displayed: TokenUsageDashboard | TokenUsageRange;
  projectId?: number;
  dates?: { from: string; to: string };
}) {
  const pending = useRef<AbortController>();
  const [state, setState] = useState<"idle" | "pending" | "changed" | "error">("idle");
  useEffect(() => {
    setState("idle");
    return () => pending.current?.abort();
  }, [displayed]);

  async function download() {
    const request = new AbortController();
    pending.current = request;
    setState("pending");
    try {
      const file = await fetchTokenUsageExport(displayed, request.signal, projectId, dates);
      if (request.signal.aborted) return;
      if (!file) {
        setState("changed");
        return;
      }
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = "token-usage.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      setState("idle");
    } catch {
      if (!request.signal.aborted) setState("error");
    }
  }

  return <>
    <button className="text-button" type="button" disabled={state === "pending"} onClick={() => void download()}>
      {state === "pending" ? "正在核对用量…" : "导出 JSON"}
    </button>
    {state === "changed" && <p role="alert">用量或可见范围已变化，请刷新报表后再导出。</p>}
    {state === "error" && <p role="alert">导出失败，请确认访问权限后重试。</p>}
  </>;
}

const outcomeNames = {
  processed: "已处理", rejected: "上游拒绝", usage_missing: "用量未知", unconfirmed: "结果未确认",
};
const backendNames = { docker: "Docker", substrate: "Substrate", unknown: "未确认", mixed: "多种后端" };

function requestResult({ outcome, rateLimitRetryAt }: TokenUsageTaskEvidence["requests"][number]) {
  if (outcome !== "rejected" || rateLimitRetryAt === undefined) return outcomeNames[outcome];
  if (!rateLimitRetryAt) return "模型限流 · 重试时间未知";
  // Display whole seconds without inviting a retry before a fractional delay has elapsed.
  const time = new Date(Math.ceil(Date.parse(rateLimitRetryAt) / 1000) * 1000);
  return <>模型限流 · 上游建议 <time dateTime={rateLimitRetryAt}>{time.toLocaleString("zh-CN", { timeZoneName: "short" })}</time> 后重试</>;
}

export function UsageTaskDetails({ taskId, taskRef, taskHref }: { taskId: string; taskRef: string; taskHref?: string }) {
  const [evidence, setEvidence] = useState<TokenUsageTaskEvidence | null>();
  const [outcome, setOutcome] = useState("");
  useEffect(() => {
    let request: AbortController | undefined;
    function load() {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      setEvidence(undefined);
      void fetchTokenUsageTask(taskId, taskRef, signal).then(
        result => { if (!signal.aborted) setEvidence(result); },
        () => { if (!signal.aborted) setEvidence(null); },
      );
    }
    load();
    window.addEventListener("focus", load);
    return () => {
      window.removeEventListener("focus", load);
      request?.abort();
    };
  }, [taskId, taskRef]);
  if (evidence === undefined) return <p role="status">正在读取执行记录…</p>;
  if (!evidence) return <p role="alert">执行记录不可用。请核对项目权限，或收起后重新查看。</p>;
  const { authorizationSource, sessionStatus, sessionRef, requestCount, requests } = evidence;
  const missing = requestCount === null ? "未记录" : requests.filter(row => row.outcome === "usage_missing").length;
  const rows = outcome ? requests.filter(row => row.outcome === outcome) : requests;
  return <section aria-label="任务执行记录">
    <div className="token-range-result">
      {taskHref && <a className="text-button" href={taskHref} target="_blank" rel="noreferrer">打开任务详情</a>}
      <span>{taskStatusLabel(evidence.status)} · {backendNames[evidence.backend]}</span>
      <span>启动授权来源 <strong>{authorizationSource ? credentialSourceLabel(authorizationSource) : "未记录"}</strong></span>
      {sessionStatus && <span>我的终端会话 <strong>{sessionStatus === "OPEN" ? "已打开" : "已关闭"}</strong></span>}
      {taskHref && sessionRef && <a className="text-button" href={`${taskHref}&session=${encodeURIComponent(sessionRef)}`}
        target="_blank" rel="noreferrer">查看我的会话</a>}
    </div>
    <p>含该任务所有日期的 Codex Responses 网关回执和终端请求。同一响应只计一次。重试只统计网关向上游重发同一请求的次数。</p>
    <div className="token-task-counts">
      <span>请求回执 <strong>{requestCount ?? "未记录"}</strong></span>
      <span>重试 <strong>{evidence.retryCount ?? "未记录"}</strong></span>
      <span>派发前授权到期 <strong>{evidence.expiredAuthorizationCount ?? "未记录"}</strong></span>
      <span>用量未知 <strong>{missing}</strong></span>
    </div>
    {requestCount !== null && <>
      <label className="token-custom-range-dimension">请求结果
        <select value={outcome} onChange={event => setOutcome(event.currentTarget.value)}>
          <option value="">全部</option>
          {Object.entries(outcomeNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </label>
      {rows.length ? <div className="token-task-requests" tabIndex={0} aria-label="请求回执" role="region">
        <table className="token-top-table">
          <thead><tr><th scope="col">网关</th><th scope="col">请求结果</th>
            <th scope="col" className="num">耗时（ms）</th><th scope="col" className="num">Token</th></tr></thead>
          <tbody>
            {rows.map(row => <tr key={row.requestRef}>
              <td>{row.gateway === "substrate_actor" ? "Substrate Actor" : "任务令牌"}</td>
              <td>{requestResult(row)}</td>
              <td className="num">{row.durationMs.toLocaleString("zh-CN")}</td>
              <td className="num">{row.totalTokens?.toLocaleString("zh-CN") ?? "未知"}</td>
            </tr>)}
          </tbody>
        </table>
      </div> : <p role="status">没有符合条件的请求记录。</p>}
    </>}
  </section>;
}
