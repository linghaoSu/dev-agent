const sha = /^[a-f0-9]{40}$/;

export function frozenRebaseTarget(payload: unknown): { targetProjectId: number; targetHeadSha: string } | undefined {
  const rebase = record(record(payload)?.ciRebase);
  const targetProjectId = rebase?.targetProjectId;
  const targetHeadSha = rebase?.targetHeadSha;
  if (typeof targetProjectId !== "number" || typeof targetHeadSha !== "string" || !sha.test(targetHeadSha)) return undefined;
  return { targetProjectId, targetHeadSha };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
