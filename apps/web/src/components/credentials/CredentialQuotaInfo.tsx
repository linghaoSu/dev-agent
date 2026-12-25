import type { CredentialQuota } from "@ci-agent/shared";

function time(value: number) {
  return new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const CODEX_PLAN_LABELS: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus (1x)",
  team: "Team (1x)",
  business: "Business (1x)",
  edu: "Edu (1x)",
  edu_plus: "Edu Plus (1x)",
  enterprise: "Enterprise (2x)",
  ent26: "Enterprise (2x)",
  prolite: "Pro Lite (5x)",
  self_serve_business_prolite: "Pro Lite (5x)",
  pro: "Pro (20x)",
  edu_pro: "Edu Pro (20x)",
  promax: "Pro Max (40x)",
};

export function planLabelForQuota(quota?: CredentialQuota): string | undefined {
  if (!quota) return undefined;
  if (quota.source === "codex" && quota.planType) {
    return CODEX_PLAN_LABELS[quota.planType.toLowerCase()] ?? quota.planType;
  }
  if (quota.source === "copilot" && quota.entitlement && quota.entitlement > 0) {
    return `额度 ${quota.entitlement}`;
  }
  return undefined;
}

export function CredentialQuotaInfo({
  quota,
  reserveQuotaPercent,
  reserveQuotaWeeklyPercent,
}: {
  quota?: CredentialQuota;
  reserveQuotaPercent?: number;
  reserveQuotaWeeklyPercent?: number;
}) {
  const now = Date.now();
  const rows = quota?.windows.filter((w) => !w.resetsAt || w.resetsAt > now);
  const planLabel = planLabelForQuota(quota);
  const shortReserve = reserveQuotaPercent && reserveQuotaPercent > 0 ? reserveQuotaPercent : undefined;
  const weeklyReserve = reserveQuotaWeeklyPercent && reserveQuotaWeeklyPercent > 0 ? reserveQuotaWeeklyPercent : undefined;
  const isCodex = quota?.source === "codex" || weeklyReserve !== undefined;
  const meta = (planLabel || shortReserve !== undefined || weeklyReserve !== undefined) ? (
    <span className="credential-quota-meta">
      {planLabel && <span className="credential-quota-tag">{planLabel}</span>}
      {shortReserve !== undefined && (
        <span className="credential-quota-tag">{isCodex ? `5h 保底 ${shortReserve}%` : `保底 ${shortReserve}%`}</span>
      )}
      {weeklyReserve !== undefined && <span className="credential-quota-tag">周保底 {weeklyReserve}%</span>}
    </span>
  ) : null;
  if (!quota || !rows?.length) {
    return (
      <span className="credential-quota">
        {meta}
        <span>用量未知 · 暂无有效额度数据</span>
      </span>
    );
  }
  return (
    <span className="credential-quota">
      {meta}
      {rows.map(({ unit, remaining, limit, minutes, resetsAt }, i) => {
        const isWeekly = minutes !== undefined && minutes > 1440;
        const window = !minutes ? "配额" : minutes === 10080 ? "每周" :
          minutes % 60 === 0 ? minutes / 60 + " 小时" : minutes + " 分钟";
        const label = unit === "percent" ? window : unit === "requests" ? "请求速率" : "Token 速率";
        const isEmpty = remaining === 0;
        const windowReserve = isWeekly ? weeklyReserve : shortReserve;
        const isReserved = !isEmpty && unit === "percent" && windowReserve !== undefined && remaining <= windowReserve;
        return (
          <span key={i} className={isEmpty ? "empty" : isReserved ? "reserved" : undefined}>
            {label}已用 {unit === "percent" ? Number((100 - remaining).toFixed(2)) + "%" : (limit ?? remaining) - remaining}
            {" · "}剩余 {Number(remaining.toFixed(2))}{unit === "percent" ? "%" : " / " + limit}
            {isReserved && "（已达保底，暂停分配）"}
            {unit === "percent" && <meter aria-label={label + "剩余百分比"} max={100} value={remaining} />}
            {resetsAt && <small> {time(resetsAt)} 重置</small>}
          </span>
        );
      })}
      <small>{now - quota.observedAt > 900000 ? "上次记录" : "更新于"} {time(quota.observedAt)}</small>
    </span>
  );
}
