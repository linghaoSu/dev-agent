import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import type { ProfileRepositoryConventions, ProfileRule, ProfileRuleContent, ProfileRuleStatus } from "@ci-agent/shared";
import {
  estimateProfileTokens,
  PROFILE_RULE_CATEGORIES,
  PROFILE_RULE_LIMITS,
  PROFILE_RULE_STRENGTHS,
  PROFILE_RULE_TRIGGERS,
  profileRuleMatchesPath,
  renderProfileRule,
} from "@ci-agent/shared";
import {
  ApiError,
  actOnProfileRule,
  createProfileRule,
  fetchProfileMergeRequestPaths,
  fetchProfileMergeRequests,
  fetchProfileRepositoryConventions,
  updateProfileRule,
} from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import {
  CATEGORY_LABEL,
  cleanContent,
  contentOf,
  emptyContent,
  EVIDENCE_LABEL,
  filterRules,
  LANGUAGE_CHOICES,
  mentionsContract,
  ORIGIN_LABEL,
  isAutoDisabledProfileRule,
  ruleIsStale,
  relativeDay,
  ruleId,
  shortDate,
  STATUS_LABEL,
  statusCounts,
  STRENGTH_HINT,
  STRENGTH_LABEL,
  TRIGGER_LABEL,
  type RuleFilter,
  type RuleSort,
} from "./model.ts";
import type { ProfileContext } from "./ProjectProfileView.tsx";

export function StatusBadge({ status }: { status: ProfileRuleStatus }) {
  return <span className={`pp-badge st-${status}`}>{STATUS_LABEL[status]}</span>;
}

export function StrengthBadge({ strength }: { strength: ProfileRule["strength"] }) {
  return <span className={`pp-badge sg-${strength}`}>{STRENGTH_LABEL[strength]}</span>;
}

export function Globs({ rule }: { rule: Pick<ProfileRule, "pathGlobs" | "languages"> }) {
  return (
    <span className="pp-globs">
      {rule.pathGlobs.length > 0 ? rule.pathGlobs.map((glob) => <code className="pp-glob" key={glob}>{glob}</code>) : <span className="pp-faint">全项目</span>}
      {rule.languages.length > 0 ? <span className="pp-faint">{rule.languages.join("/")}</span> : null}
    </span>
  );
}

function RepositoryConventions({ projectId }: { projectId: string }) {
  const [result, setResult] = useState<ProfileRepositoryConventions>();
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let current = true;
    fetchProfileRepositoryConventions(projectId).then(
      (next) => { if (current) setResult(next); },
      (caught) => { if (current) setError(caught instanceof ApiError ? caught.message : "无法读取仓库约定"); },
    );
    return () => { current = false; };
  }, [projectId, retry]);

  return (
    <section aria-labelledby="profile-repository-conventions" className="pp-card profile-repository-conventions">
      <div className="pp-card-head">
        <h2 id="profile-repository-conventions">仓库约定</h2>
        <span className="pp-note">来自仓库文件 · 只读</span>
      </div>
      {error ? (
        <InlineNotice tone="error" action={<button className="text-button" onClick={() => {
          setError(undefined);
          setRetry((value) => value + 1);
        }} type="button">重试</button>}>{error}</InlineNotice>
      ) : !result ? <p className="pp-note" role="status">正在读取仓库约定…</p> : !result.branch ? (
        <p className="pp-note">该项目没有默认分支。</p>
      ) : (
        <>
          <p className="pp-note">默认分支 <code>{result.branch}</code>{result.commit ? <> · <code>{result.commit.slice(0, 12)}</code></> : null}</p>
          {result.files.map((file) => file.state === "available" ? (
            <details key={file.path}>
              <summary><code>{file.path}</code></summary>
              <pre>{file.text || "此文件为空。"}</pre>
            </details>
          ) : (
            <p className="pp-note" key={file.path}>
              <code>{file.path}</code> · {file.state === "missing" ? "未找到" : file.state === "invalid" ? "文件不是可预览的文本或超过 64 KB" : "暂时无法读取"}
            </p>
          ))}
        </>
      )}
    </section>
  );
}

const STATUS_ORDER: Array<RuleFilter["status"]> = ["active", "candidate", "disabled", "rejected", "expired", "all"];

export function RuleListPage({ context }: { context: ProfileContext }) {
  const { profile, projectId, now } = context;
  const navigate = useNavigate();
  const [filter, setFilter] = useState<RuleFilter>({ status: "active", category: "", strength: "", path: "", neverCited: false, stale: false });
  const [sort, setSort] = useState<RuleSort>("cited");
  const counts = statusCounts(profile.rules);
  const rules = useMemo(() => filterRules(profile.rules, filter, sort), [profile.rules, filter, sort]);
  const sortHeader = (key: RuleSort, label: string) => (
    <th aria-sort={sort === key ? "descending" : "none"}>
      <button className="pp-sort" onClick={() => setSort(key)} type="button">{label}{sort === key ? " ↓" : ""}</button>
    </th>
  );

  return (
    <>
      <RepositoryConventions key={projectId} projectId={projectId} />
      <section className="settings-card">
        <div className="pp-filters">
          <div className="pp-filter">
            <span>状态</span>
            <div className="pp-chips" role="group" aria-label="按状态筛选">
              {STATUS_ORDER.map((status) => (
                <button
                  aria-pressed={filter.status === status}
                  className={filter.status === status ? "on" : undefined}
                  key={status}
                  onClick={() => setFilter({ ...filter, status })}
                  type="button"
                >
                  {status === "all" ? "全部" : STATUS_LABEL[status]} <span className="pp-count">{counts[status]}</span>
                </button>
              ))}
            </div>
          </div>
          <label className="pp-filter">
            <span>类别</span>
            <select onChange={(event) => setFilter({ ...filter, category: event.currentTarget.value as RuleFilter["category"] })} value={filter.category}>
              <option value="">全部</option>
              {PROFILE_RULE_CATEGORIES.map((category) => <option key={category} value={category}>{CATEGORY_LABEL[category]}</option>)}
            </select>
          </label>
          <label className="pp-filter">
            <span>强度</span>
            <select onChange={(event) => setFilter({ ...filter, strength: event.currentTarget.value as RuleFilter["strength"] })} value={filter.strength}>
              <option value="">全部</option>
              {PROFILE_RULE_STRENGTHS.map((strength) => <option key={strength} value={strength}>{STRENGTH_LABEL[strength]} · {STRENGTH_HINT[strength]}</option>)}
            </select>
          </label>
          <label className="pp-check pp-filter-never">
            <input checked={filter.neverCited} onChange={(event) => setFilter({ ...filter, neverCited: event.currentTarget.checked })} type="checkbox" />
            只看从未命中
          </label>
          <label className="pp-check pp-filter-never">
            <input checked={filter.stale ?? false} onChange={(event) => setFilter({ ...filter, stale: event.currentTarget.checked })} type="checkbox" />
            可能过期 <span className="pp-count">{profile.rules.filter((rule) => ruleIsStale(rule)).length}</span>
          </label>
          <label className="pp-filter pp-filter-path">
            <span>按路径筛选（列出会命中该文件的规则）</span>
            <input onChange={(event) => setFilter({ ...filter, path: event.currentTarget.value })} placeholder="src/views/invoice/InvoiceList.vue" value={filter.path} />
          </label>
          <span className="pp-spacer" />
          {profile.role !== "reporter" ? (
            <Link className="text-button primary-button" to={`/profile/${projectId}/rules/new`}>{profile.role === "maintainer" ? "新建偏好" : "提议偏好"}</Link>
          ) : null}
        </div>
        {rules.length === 0 ? (
          <p className="pp-empty">{profile.rules.length === 0 ? "还没有规则。" : `没有符合筛选条件的规则。${filter.path ? "换一个路径试试，或清空路径筛选。" : ""}`}</p>
        ) : (
          <table className="pp-table">
            <thead>
              <tr>
                {sortHeader("seq", "编号")}
                <th>规则</th>
                <th>范围</th>
                {sortHeader("inject", "注入")}
                {sortHeader("cited", "最后命中")}
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((rule) => (
                <tr
                  className="pp-row"
                  key={rule.seq}
                  onClick={() => navigate(`/profile/${projectId}/rules/${rule.seq}`)}
                >
                  <td><Link className="pp-rid" onClick={(event) => event.stopPropagation()} to={`/profile/${projectId}/rules/${rule.seq}`}>{ruleId(rule.seq)}</Link></td>
                  <td>
                    <div className="pp-rtitle">{rule.pinned ? <span className="pp-pin" title="置顶">置顶</span> : null}{rule.title}</div>
                    <div className="pp-rsub">
                      <StrengthBadge strength={rule.strength} />
                      <span className="pp-badge cat">{CATEGORY_LABEL[rule.category]}</span>
                      <span>{rule.triggers.map((trigger) => TRIGGER_LABEL[trigger]).join(" · ")}</span>
                      <span className="pp-faint">· {ORIGIN_LABEL[rule.origin]}</span>
                      {ruleIsStale(rule) ? <span className="pp-flag" title={`收集于 ${shortDate(rule.staleSince)} 判定`}>⚠ 可能过期</span> : null}
                      {isAutoDisabledProfileRule(rule) ? <span className="pp-flag pp-danger">自动停用：{rule.statusNote}</span>
                        : rule.statusNote ? <span className="pp-faint">· {rule.statusNote}</span> : null}
                    </div>
                  </td>
                  <td><Globs rule={rule} /></td>
                  <td className="pp-when">{rule.injectCount}{rule.lastInjectedAt ? <div className="pp-faint">{relativeDay(rule.lastInjectedAt, now)}</div> : null}</td>
                  <td className="pp-when">
                    {rule.status === "candidate" ? <span className="pp-faint">候选不注入</span>
                      : rule.lastCitedAt ? <><b>{relativeDay(rule.lastCitedAt, now)}</b><div className="pp-faint">共 {rule.citeCount} 次</div></>
                        : <span className="pp-never">从未命中</span>}
                  </td>
                  <td><StatusBadge status={rule.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <p className="pp-note">「命中」是 agent 在评审意见里引用该规则（判定本次改动违反了它）；「注入」是被选进 prompt 的次数。「从未命中」的生效规则可以考虑清理。「可能过期」由定时收集判定：180 天未被引用，且 glob 在默认分支上已匹配不到文件或注入 30 次以上从未被引用；只提示，不会自动停用。「自动停用」是负信号累积达到收集设置里的阈值，由系统停用，可在编辑页重新启用。</p>
    </>
  );
}

/** Recent merge requests' changed paths, read once per project for the editor's hit list. */
const recentPathsCache = new Map<string, Promise<string[]>>();
const RECENT_FOR_HITS = 5;

function recentPaths(projectId: string): Promise<string[]> {
  let cached = recentPathsCache.get(projectId);
  if (!cached) {
    cached = fetchProfileMergeRequests(projectId)
      .then((mergeRequests) => Promise.all(mergeRequests.slice(0, RECENT_FOR_HITS).map((mr) =>
        fetchProfileMergeRequestPaths(projectId, mr.iid).then((result) => result.paths).catch(() => [] as string[]))))
      .then((lists) => [...new Set(lists.flat())]);
    cached.catch(() => recentPathsCache.delete(projectId));
    recentPathsCache.set(projectId, cached);
  }
  return cached;
}

export function RuleEditorPage({ context }: { context: ProfileContext }) {
  const { profile, projectId, putRule, now } = context;
  const navigate = useNavigate();
  const params = useParams();
  const seq = params.seq ? Number(params.seq) : undefined;
  const original = seq !== undefined ? profile.rules.find((rule) => rule.seq === seq) : undefined;
  const [draft, setDraft] = useState<ProfileRuleContent>(() => (original ? contentOf(original) : emptyContent()));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paths, setPaths] = useState<string[] | null>(null);
  const [pathsError, setPathsError] = useState(false);

  useEffect(() => {
    setDraft(original ? contentOf(original) : emptyContent());
    // Only when the rule itself changes identity; edits in progress stay.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seq, original?.version]);

  useEffect(() => {
    let cancelled = false;
    recentPaths(projectId).then((list) => { if (!cancelled) setPaths(list); }).catch(() => { if (!cancelled) setPathsError(true); });
    return () => { cancelled = true; };
  }, [projectId]);

  if (seq !== undefined && !original) {
    return <InlineNotice tone="error" title="规则不存在">{`没有 ${ruleId(seq)}。`} <Link to={`/profile/${projectId}/rules`}>返回列表</Link></InlineNotice>;
  }
  if (!original && profile.role === "reporter") {
    return <InlineNotice tone="info">Reporter 只能查看画像；提议规则需要 Developer 及以上权限。</InlineNotice>;
  }

  const maintainer = profile.role === "maintainer";
  const readOnly = original ? !maintainer || original.status === "rejected" || original.status === "expired" : false;
  const isCandidate = original?.status === "candidate";
  const clean = cleanContent(draft);
  const valid = clean.title !== "" && clean.body !== "" && clean.triggers.length > 0;
  const previewSeq = original?.seq ?? profile.rules.reduce((max, rule) => Math.max(max, rule.seq), 0) + 1;
  const rendered = renderProfileRule({ ...clean, seq: previewSeq }, true);
  const hits = paths ? paths.filter((path) => profileRuleMatchesPath(clean, path)) : [];
  const title = !original ? (maintainer ? "新建偏好" : "提议偏好")
    : isCandidate && maintainer ? `确认候选 ${ruleId(original.seq)}`
      : `${readOnly ? "查看" : "编辑"} ${ruleId(original.seq)}`;
  const set = (patch: Partial<ProfileRuleContent>) => setDraft((current) => ({ ...current, ...patch }));

  const run = async (work: () => Promise<ProfileRule>, after: "list" | "stay" = "list") => {
    setSaving(true);
    setError(null);
    try {
      const rule = await work();
      putRule(rule);
      if (after === "list") navigate(`/profile/${projectId}/rules`);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "保存失败");
      if (caught instanceof ApiError && caught.status === 409) void context.reload();
    } finally {
      setSaving(false);
    }
  };

  const save = () => run(() => original
    ? updateProfileRule(projectId, original.seq, clean, original.version, isCandidate)
    : createProfileRule(projectId, clean));
  const act = (action: "disable" | "enable") => run(async () =>
    (await actOnProfileRule(projectId, original!.seq, { action })) as ProfileRule);

  return (
    <>
      <div className="pp-crumb"><Link to={`/profile/${projectId}/rules`}>评审偏好</Link> › {title}</div>
      {original && !maintainer ? (
        <InlineNotice tone="info">只有 Maintainer 能修改{original.status === "active" ? "生效规则" : "规则"}。{profile.role === "developer" ? "你可以新建一条候选来提议修改。" : ""}</InlineNotice>
      ) : null}
      {!original && !maintainer ? (
        <InlineNotice tone="info">你是 Developer：提交后进入候选审批队列，由 Maintainer 确认后才会注入 prompt。</InlineNotice>
      ) : null}
      {original && (original.status === "rejected" || original.status === "expired") ? (
        <InlineNotice tone="info">{STATUS_LABEL[original.status]}的规则不能编辑；需要时在候选审批里恢复为候选。</InlineNotice>
      ) : null}
      <div className="pp-edit-grid">
        <section className="settings-card pp-form">
          <label className="pp-field">
            <span>标题 <em>（≤ {PROFILE_RULE_LIMITS.title} 字）</em></span>
            <input disabled={readOnly} maxLength={PROFILE_RULE_LIMITS.title} onChange={(event) => set({ title: event.currentTarget.value })} placeholder="一句话说清规则，例如：金额字段一律用 Decimal 字符串传输" value={draft.title} />
          </label>
          <label className="pp-field">
            <span>规则内容 <em>（≤ {PROFILE_RULE_LIMITS.body} 字，写给 agent 看：要求什么、例外情况）</em></span>
            <textarea disabled={readOnly} maxLength={PROFILE_RULE_LIMITS.body} onChange={(event) => set({ body: event.currentTarget.value })} rows={4} value={draft.body} />
          </label>
          <label className="pp-field">
            <span>原因 <em>（可选，帮助 agent 判断边界）</em></span>
            <input disabled={readOnly} maxLength={PROFILE_RULE_LIMITS.why} onChange={(event) => set({ why: event.currentTarget.value })} value={draft.why ?? ""} />
          </label>
          <div className="pp-row2">
            <label className="pp-field">
              <span>类别</span>
              <select disabled={readOnly} onChange={(event) => set({ category: event.currentTarget.value as ProfileRuleContent["category"] })} value={draft.category}>
                {PROFILE_RULE_CATEGORIES.map((category) => <option key={category} value={category}>{CATEGORY_LABEL[category]}</option>)}
              </select>
            </label>
            <div className="pp-field">
              <span>强度</span>
              <div className="pp-chips" role="group" aria-label="强度">
                {PROFILE_RULE_STRENGTHS.map((strength) => (
                  <button aria-pressed={draft.strength === strength} className={draft.strength === strength ? "on" : undefined} disabled={readOnly} key={strength} onClick={() => set({ strength })} type="button">
                    {STRENGTH_LABEL[strength]} · {STRENGTH_HINT[strength]}
                  </button>
                ))}
              </div>
            </div>
          </div>
          {draft.strength === "avoid" ? (
            <InlineNotice tone="warning">AVOID 规则会让机器人在匹配范围内不再提出这类意见。请确认这不会压制真实问题。</InlineNotice>
          ) : null}
          <div className="pp-field">
            <span>适用路径 <em>（glob，留空 = 全项目；与审查视图忽略规则同一种写法）</em></span>
            <div className="pp-glob-list">
              {draft.pathGlobs.map((glob, index) => (
                <div className="pp-glob-item" key={index}>
                  <input
                    aria-label={`适用路径 ${index + 1}`}
                    className="mono"
                    disabled={readOnly}
                    onChange={(event) => set({ pathGlobs: draft.pathGlobs.map((item, at) => (at === index ? event.currentTarget.value : item)) })}
                    placeholder="src/api/**"
                    value={glob}
                  />
                  {readOnly ? null : (
                    <button aria-label="删除这条路径" className="text-button" onClick={() => set({ pathGlobs: draft.pathGlobs.filter((_, at) => at !== index) })} type="button">删除</button>
                  )}
                </div>
              ))}
              {readOnly || draft.pathGlobs.length >= PROFILE_RULE_LIMITS.pathGlobs ? null : (
                <button className="text-button pp-add" onClick={() => set({ pathGlobs: [...draft.pathGlobs, ""] })} type="button">＋ 添加路径</button>
              )}
            </div>
          </div>
          <div className="pp-row2">
            <div className="pp-field">
              <span>语言 <em>（不选 = 全部）</em></span>
              <div className="pp-checks">
                {[...new Set([...LANGUAGE_CHOICES, ...draft.languages])].map((language) => (
                  <label className="pp-check" key={language}>
                    <input
                      checked={draft.languages.includes(language)}
                      disabled={readOnly}
                      onChange={(event) => set({ languages: event.currentTarget.checked ? [...draft.languages, language] : draft.languages.filter((item) => item !== language) })}
                      type="checkbox"
                    />
                    {language}
                  </label>
                ))}
              </div>
            </div>
            <div className="pp-field">
              <span>注入到</span>
              <div className="pp-checks">
                {PROFILE_RULE_TRIGGERS.map((trigger) => (
                  <label className="pp-check" key={trigger}>
                    <input
                      checked={draft.triggers.includes(trigger)}
                      disabled={readOnly}
                      onChange={(event) => set({ triggers: event.currentTarget.checked ? PROFILE_RULE_TRIGGERS.filter((item) => item === trigger || draft.triggers.includes(item)) : draft.triggers.filter((item) => item !== trigger) })}
                      type="checkbox"
                    />
                    {TRIGGER_LABEL[trigger]}
                  </label>
                ))}
              </div>
              <em className="pp-help">「评审」也覆盖审查视图任务。</em>
            </div>
          </div>
          <div className="pp-row2">
            <label className="pp-field">
              <span>反例 <em>（可选）</em></span>
              <textarea className="mono" disabled={readOnly} maxLength={PROFILE_RULE_LIMITS.example} onChange={(event) => set({ examples: { ...draft.examples, bad: event.currentTarget.value } })} placeholder="amount: number" rows={3} value={draft.examples.bad ?? ""} />
            </label>
            <label className="pp-field">
              <span>正例 <em>（可选）</em></span>
              <textarea className="mono" disabled={readOnly} maxLength={PROFILE_RULE_LIMITS.example} onChange={(event) => set({ examples: { ...draft.examples, good: event.currentTarget.value } })} placeholder="amount: string" rows={3} value={draft.examples.good ?? ""} />
            </label>
          </div>
          <label className="pp-check">
            <input checked={draft.pinned} disabled={readOnly || !maintainer} onChange={(event) => set({ pinned: event.currentTarget.checked })} type="checkbox" />
            置顶：预算内优先注入
          </label>
          {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
          {readOnly ? null : (
            <div className="pp-form-actions">
              <span className="pp-faint">{original ? `版本 v${original.version}；内容有改动时保存为 v${original.version + 1}，已运行任务记录的是当时的版本` : "编号保存后分配"}</span>
              <div className="pp-buttons">
                {original?.status === "active" ? <button className="danger-button" disabled={saving} onClick={() => void act("disable")} type="button">停用</button> : null}
                {original?.status === "disabled" ? <button className="text-button" disabled={saving} onClick={() => void act("enable")} type="button">重新启用</button> : null}
                <Link className="text-button" to={`/profile/${projectId}/rules`}>取消</Link>
                <button className="text-button primary-button" disabled={!valid || saving} onClick={() => void save()} type="button">
                  {!original ? (maintainer ? "保存并生效" : "提交为候选") : isCandidate ? "确认并生效" : "保存修改"}
                </button>
              </div>
            </div>
          )}
        </section>
        <div className="pp-side">
          <section className="settings-card pp-side-card">
            <h3>注入后的样子 <span className="pp-tok">≈ {estimateProfileTokens(rendered)} token</span></h3>
            <pre className="pp-code">{rendered}</pre>
            <p className="pp-faint">预算紧张时先裁掉正反示例，只留正文。项目预算 {profile.settings.injectTokenBudget} token。</p>
            {mentionsContract(clean) ? (
              <InlineNotice tone="warning">规则内容提到了输出格式或推送。这类要求不会生效：契约块在画像之后，并由「契约优先声明」收尾。</InlineNotice>
            ) : null}
          </section>
          <section className="settings-card pp-side-card">
            <h3>最近 {RECENT_FOR_HITS} 个 MR 中会命中的文件 <span className="pp-count">{paths ? hits.length : "…"}</span></h3>
            {pathsError ? <p className="pp-faint">暂时读不到最近的 MR。</p>
              : !paths ? <p className="pp-faint">加载中…</p>
                : hits.length > 0 ? (
                  <ul className="pp-hits">{hits.slice(0, 30).map((path) => <li key={path}><code>{path}</code></li>)}</ul>
                ) : <p className="pp-faint">没有文件命中，检查一下 glob 是否写对。</p>}
          </section>
          {original ? (
            <section className="settings-card pp-side-card">
              <h3>来源证据 <span className="pp-count">{original.evidence.length}</span></h3>
              <EvidenceList rule={original} />
              <dl className="pp-kv">
                <dt>来源</dt><dd>{ORIGIN_LABEL[original.origin]}</dd>
                {original.createdByUsername ? <><dt>创建人</dt><dd>{original.createdByUsername}</dd></> : null}
                {original.confirmedByUsername ? <><dt>确认人</dt><dd>{original.confirmedByUsername} · {shortDate(original.confirmedAt)}</dd></> : null}
                {original.statusNote ? <><dt>状态说明</dt><dd>{original.statusNote}</dd></> : null}
                {original.status === "active" ? <><dt>认可 / 否决</dt><dd>近 90 天 {original.acceptCount} / {original.rejectCount}</dd></> : null}
                <dt>注入</dt><dd>{original.injectCount} 次 · 最近 {relativeDay(original.lastInjectedAt, now)}</dd>
                <dt>命中</dt><dd>{original.citeCount > 0 ? `${original.citeCount} 次 · 最近 ${relativeDay(original.lastCitedAt, now)}` : "从未命中"}</dd>
              </dl>
            </section>
          ) : null}
        </div>
      </div>
    </>
  );
}

export function EvidenceList({ rule }: { rule: ProfileRule }) {
  if (rule.evidence.length === 0) return <p className="pp-faint">手工添加，无外部证据。</p>;
  return (
    <div className="pp-evidence">
      {rule.evidence.map((item) => (
        <div className="pp-ev" key={item.id}>
          <div className="pp-ev-head">
            <span>{EVIDENCE_LABEL[item.kind]}{item.authorUsername ? ` · ${item.authorUsername}` : ""} · {shortDate(item.observedAt)}</span>
            {item.url ? <a href={item.url} rel="noreferrer" target="_blank">{item.mergeRequestIid ? `!${item.mergeRequestIid}` : "链接"}</a>
              : item.mergeRequestIid ? <span>!{item.mergeRequestIid}</span> : null}
          </div>
          {item.quote ? <q>{item.quote}</q> : null}
        </div>
      ))}
    </div>
  );
}
