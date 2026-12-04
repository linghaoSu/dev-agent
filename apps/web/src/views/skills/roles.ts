import { useEffect, useState } from "react";

import { fetchSkillRoles, type SkillRoleView } from "../../api.ts";

/** The role slots, fetched once per page load and shared by every component that names a slot. */
let cached: Promise<SkillRoleView[]> | undefined;

export function loadSkillRoles(): Promise<SkillRoleView[]> {
  cached ??= fetchSkillRoles().catch((error: unknown) => {
    cached = undefined;
    throw error;
  });
  return cached;
}

export function useSkillRoles(): SkillRoleView[] {
  const [roles, setRoles] = useState<SkillRoleView[]>([]);
  useEffect(() => {
    let cancelled = false;
    loadSkillRoles().then((loaded) => { if (!cancelled) setRoles(loaded); }, () => undefined);
    return () => { cancelled = true; };
  }, []);
  return roles;
}

/** Slot id → label (`review` → 评审); unknown ids fall back to the id. */
export function useRoleLabels(): Record<string, string> {
  return Object.fromEntries(useSkillRoles().map((role) => [role.id, role.label]));
}
