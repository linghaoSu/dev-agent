import type { CredentialQuota } from "@ci-agent/shared";

function time(value: number) {
  return new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function CredentialQuotaInfo({ quota }: { quota?: CredentialQuota }) {
  const now = Date.now();
  const rows = quota?.windows.filter(w => !w.resetsAt || w.resetsAt > now);
  if (!quota || !rows?.length) return <span className="credential-quota">用量未知 · 暂无有效额度数据</span>;
  return <span className="credential-quota">
    {rows.map(({ unit, remaining, limit, minutes, resetsAt }, i) => {
      const window = !minutes ? "配额" : minutes === 10080 ? "每周" :
        minutes % 60 === 0 ? minutes / 60 + " 小时" : minutes + " 分钟";
      const label = unit === "percent" ? window : unit === "requests" ? "请求速率" : "Token 速率";
      return <span key={i} className={remaining === 0 ? "empty" : undefined}>
        {label}已用 {unit === "percent" ? Number((100 - remaining).toFixed(2)) + "%" : (limit ?? remaining) - remaining}
        {" · "}剩余 {Number(remaining.toFixed(2))}{unit === "percent" ? "%" : " / " + limit}
        {unit === "percent" && <meter aria-label={label + "剩余百分比"} max={100} value={remaining} />}
        {resetsAt && <small> {time(resetsAt)} 重置</small>}
      </span>;
    })}
    <small>{now - quota.observedAt > 900000 ? "上次记录" : "更新于"} {time(quota.observedAt)}</small>
  </span>;
}
