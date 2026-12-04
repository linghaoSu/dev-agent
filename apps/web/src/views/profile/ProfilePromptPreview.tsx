import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";

import type { ProfileMergeRequestSummary, ProfilePromptPreview, ProfileRuleTrigger } from "@ci-agent/shared";
import { PROFILE_RULE_TRIGGERS, PROFILE_SETTINGS_LIMITS, renderProfileBlock, selectProfileRules } from "@ci-agent/shared";
import {
  ApiError,
  fetchProfileMergeRequestPaths,
  fetchProfileMergeRequests,
  previewProfilePrompt,
  saveProfileSettings,
} from "../../api.ts";
import { PromptSegmentsView } from "../../components/PromptSegmentsView.tsx";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import { ruleId, TRIGGER_LABEL } from "./model.ts";
import { StrengthBadge } from "./ProfileRulesPages.tsx";
import type { ProfileContext } from "./ProjectProfileView.tsx";

type PathSource = { kind: "mr"; iid: number } | { kind: "custom" };

export function PromptPreviewPage({ context }: { context: ProfileContext }) {
  const { profile, projectId, putSettings } = context;
  const [mergeRequests, setMergeRequests] = useState<ProfileMergeRequestSummary[] | null>(null);
  const [source, setSource] = useState<PathSource | null>(null);
  const [mrPaths, setMrPaths] = useState<{ iid: number; paths: string[]; truncated: boolean } | null>(null);
  const [customText, setCustomText] = useState("");
  const [trigger, setTrigger] = useState<ProfileRuleTrigger>("review");
  const [budget, setBudget] = useState(profile.settings.injectTokenBudget);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => setBudget(profile.settings.injectTokenBudget), [profile.settings.injectTokenBudget]);

  useEffect(() => {
    let cancelled = false;
    fetchProfileMergeRequests(projectId)
      .then((list) => {
        if (cancelled) return;
        setMergeRequests(list);
        setSource((current) => current ?? (list[0] ? { kind: "mr", iid: list[0].iid } : { kind: "custom" }));
      })
      .catch((caught) => {
        if (cancelled) return;
        setMergeRequests([]);
        setSource({ kind: "custom" });
        setError(caught instanceof ApiError ? caught.message : "无法读取合并请求列表");
      });
    return () => { cancelled = true; };
  }, [projectId]);

  useEffect(() => {
    if (source?.kind !== "mr") return;
    let cancelled = false;
    setMrPaths(null);
    fetchProfileMergeRequestPaths(projectId, source.iid)
      .then((result) => { if (!cancelled) setMrPaths(result); })
      .catch((caught) => { if (!cancelled) setError(caught instanceof ApiError ? caught.message : "无法读取改动文件"); });
    return () => { cancelled = true; };
  }, [projectId, source]);

  const paths = source?.kind === "custom"
    ? customText.split("\n").map((line) => line.trim()).filter(Boolean)
    : mrPaths && source?.kind === "mr" && mrPaths.iid === source.iid ? mrPaths.paths : null;
  const selection = useMemo(
    () => (paths ? selectProfileRules({ rules: profile.rules, paths, trigger, budget, maxRules: profile.settings.injectMaxRules }) : null),
    [paths, profile.rules, trigger, budget, profile.settings.injectMaxRules],
  );
  const block = selection ? renderProfileBlock(selection) : "";
  const limits = PROFILE_SETTINGS_LIMITS.injectTokenBudget;
  const pct = (value: number) => `${Math.min(100, Math.round((value / budget) * 100))}%`;

  const saveBudget = async () => {
    setSaving(true);
    try {
      putSettings(await saveProfileSettings(projectId, { injectTokenBudget: budget }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pp-pv-grid">
      <div className="pp-pv-left">
        <section className="settings-card pp-pv-input">
          <label className="pp-field">
            <span>样例</span>
            <select
              onChange={(event) => {
                const value = event.currentTarget.value;
                setError(null);
                if (value === "custom") {
                  if (paths && !customText) setCustomText(paths.join("\n"));
                  setSource({ kind: "custom" });
                } else setSource({ kind: "mr", iid: Number(value) });
              }}
              value={source?.kind === "mr" ? String(source.iid) : "custom"}
            >
              {(mergeRequests ?? []).map((mr) => <option key={mr.iid} value={mr.iid}>!{mr.iid} {mr.title}</option>)}
              <option value="custom">自定义路径…</option>
            </select>
          </label>
          {source?.kind === "custom" ? (
            <label className="pp-field">
              <span>改动路径（每行一个）</span>
              <textarea className="mono" onChange={(event) => setCustomText(event.currentTarget.value)} placeholder={"src/api/invoice.ts\nsrc/views/invoice/InvoiceList.vue"} rows={6} value={customText} />
            </label>
          ) : (
            <div className="pp-field">
              <span>改动文件 <span className="pp-count">{paths ? paths.length : "…"}</span>{mrPaths?.truncated ? <em>（文件太多，只读了前一部分）</em> : null}</span>
              <div className="pp-pv-files">{paths ? paths.map((path) => <code key={path}>{path}</code>) : <span className="pp-faint">{mergeRequests === null ? "加载中…" : "读取改动文件…"}</span>}</div>
            </div>
          )}
          <div className="pp-field">
            <span>任务类型</span>
            <div className="pp-chips" role="group" aria-label="任务类型">
              {PROFILE_RULE_TRIGGERS.map((item) => (
                <button aria-pressed={trigger === item} className={trigger === item ? "on" : undefined} key={item} onClick={() => setTrigger(item)} type="button">{TRIGGER_LABEL[item]}</button>
              ))}
            </div>
          </div>
          {selection ? (
            <div className="pp-budget">
              <div className="pp-budget-legend">
                <span>预算 <b>{selection.usedTokens}</b> / {budget} token · {selection.selected.length} / {profile.settings.injectMaxRules} 条</span>
                <span className={selection.omitted.length > 0 ? "pp-warn" : undefined}>{selection.omitted.length > 0 ? `截掉 ${selection.omitted.length} 条` : "未截断"}</span>
              </div>
              <div className="pp-budget-bar"><span style={{ width: pct(selection.usedTokens) }} /></div>
              <label className="pp-budget-legend">
                试算预算
                <input aria-label="试算预算" max={limits.max} min={limits.min} onChange={(event) => setBudget(Number(event.currentTarget.value))} step={100} type="range" value={budget} />
                {profile.role === "maintainer" && budget !== profile.settings.injectTokenBudget ? (
                  <button className="text-button" disabled={saving} onClick={() => void saveBudget()} type="button">设为项目预算</button>
                ) : null}
              </label>
            </div>
          ) : null}
          {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
        </section>
        {selection ? (
          <section className="settings-card">
            <div className="pp-section-title"><span>选中 · 按 置顶 → 强度 → 路径特异度 → 最近命中 排序</span><span>{selection.selected.length}</span></div>
            {selection.selected.length === 0 ? <p className="pp-empty">没有命中的生效规则，本次不注入「项目画像」块。</p> : null}
            {selection.selected.map((item) => (
              <div className="pp-sel" key={item.rule.seq}>
                <Link className="pp-rid" to={`/profile/${projectId}/rules/${item.rule.seq}`}>{ruleId(item.rule.seq)}</Link>
                <div>
                  <div className="pp-rtitle">{item.rule.pinned ? <span className="pp-pin">置顶</span> : null}{item.rule.title}</div>
                  <div className="pp-rsub">
                    <StrengthBadge strength={item.rule.strength} />
                    {item.matchedGlobs.length > 0
                      ? <span>命中 {item.matchedGlobs.map((glob) => <code className="pp-glob" key={glob}>{glob}</code>)} → {item.matchedPaths.length} 个文件</span>
                      : <span className="pp-faint">{item.rule.pathGlobs.length === 0 ? "全项目规则" : ""}{item.rule.languages.length > 0 ? ` · ${item.rule.languages.join("/")}` : ""}</span>}
                    {item.withExamples || !(item.rule.examples.bad || item.rule.examples.good) ? null : <span className="pp-faint">· 示例已裁掉</span>}
                  </div>
                </div>
                <span className="pp-tok">{item.tokens} tok</span>
              </div>
            ))}
            {selection.omitted.length > 0 ? (
              <>
                <div className="pp-section-title"><span>截掉（记入任务的组成记录）</span><span>{selection.omitted.length}</span></div>
                {selection.omitted.map((item) => (
                  <div className="pp-sel omit" key={item.rule.seq}>
                    <span className="pp-rid">{ruleId(item.rule.seq)}</span>
                    <div><div className="pp-rtitle">{item.rule.title}</div><div className="pp-rsub"><span>{item.reason === "budget" ? "超出预算" : "超出条数上限"}</span></div></div>
                    <span className="pp-tok">{item.tokens} tok</span>
                  </div>
                ))}
              </>
            ) : null}
            <details className="pp-qev">
              <summary>未命中本次路径的生效规则（{selection.unmatched.length}）</summary>
              <ul className="pp-hits">{selection.unmatched.map((rule) => <li key={rule.seq}><span className="pp-rid">{ruleId(rule.seq)}</span> {rule.title}</li>)}</ul>
            </details>
          </section>
        ) : null}
      </div>
      <BlockPanel block={block} budget={budget} paths={paths} projectId={projectId} ready={selection !== null} trigger={trigger} />
    </div>
  );
}

/**
 * The block on its own, or the whole sample prompt around it (§4.5): the
 * server builds that with the same function a real task uses and cuts it into
 * layers, so the block's place among them is the one a task gets.
 */
function BlockPanel({
  projectId,
  paths,
  trigger,
  budget,
  block,
  ready,
}: {
  projectId: string;
  paths: string[] | null;
  trigger: ProfileRuleTrigger;
  budget: number;
  block: string;
  ready: boolean;
}) {
  const [view, setView] = useState<"block" | "full">("block");
  const [full, setFull] = useState<ProfilePromptPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fullRef = useRef<HTMLDivElement>(null);
  const pathsKey = paths ? paths.join("\n") : null;

  useEffect(() => {
    if (view !== "full" || pathsKey === null) return;
    let cancelled = false;
    setLoading(true);
    // Debounced: typing paths or dragging the budget should not send a request per keystroke.
    const timer = setTimeout(() => {
      previewProfilePrompt(projectId, { paths: pathsKey ? pathsKey.split("\n") : [], trigger, budget })
        .then((result) => { if (!cancelled) { setFull(result); setError(null); } })
        .catch((caught) => { if (!cancelled) setError(caught instanceof ApiError ? caught.message : "无法生成 prompt 预览"); })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [view, projectId, pathsKey, trigger, budget]);

  const jump = () => fullRef.current?.querySelector('[data-block="project-profile"]')?.scrollIntoView({ block: "center", behavior: "smooth" });

  return (
    <section className="settings-card pp-pv-block">
      <div className="pp-pv-block-head">
        <div className="pp-pv-block-title">
          <h3>{view === "block" ? "注入的「项目画像」块" : "完整 prompt 中的位置"}</h3>
          <div className="pp-chips" role="group" aria-label="显示内容">
            <button aria-pressed={view === "block"} className={view === "block" ? "on" : undefined} onClick={() => setView("block")} type="button">只看画像块</button>
            <button aria-pressed={view === "full"} className={view === "full" ? "on" : undefined} onClick={() => setView("full")} type="button">完整 prompt</button>
          </div>
        </div>
        <p>与真实任务同一个函数生成。画像块位于方法论（槽位技能或通用方法）之后、MR 上下文之前，契约优先声明仍是 prompt 的最后一块。规则只来自这里保存的画像，不读 MR 分支上的任何文件。</p>
      </div>
      {!ready ? <p className="pp-empty">选择样例后显示。</p>
        : view === "block" ? (block ? <pre className="pp-code">{block}</pre> : <p className="pp-empty">本次没有命中的规则，prompt 里不会出现这一块。</p>)
          : (
            <>
              {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
              {full ? (
                <div className="pp-full-meta">
                  <span>样例任务 <code>{full.sampleTrigger}</code> · {full.chars} 字符 · 槽位按通用方法展示（槽位绑定在技能页预览）</span>
                  {full.injectedSeqs.length > 0 ? <button className="text-button" onClick={jump} type="button">跳到画像块</button> : <span className="pp-faint">本次不注入画像块</span>}
                </div>
              ) : null}
              <div className={`pp-full${loading ? " loading" : ""}`} ref={fullRef}>
                {full ? <PromptSegmentsView segments={full.segments} testId="profile-full-prompt" /> : <p className="pp-empty">{loading ? "生成中…" : ""}</p>}
              </div>
            </>
          )}
    </section>
  );
}
