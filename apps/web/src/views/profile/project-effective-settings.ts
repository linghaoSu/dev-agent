import type { BindingTarget, ProjectEffectiveSettings, ProjectSettingSource } from "../../api.ts";

export function settingSource(source: ProjectSettingSource) {
  if (source.layer === "group") return `群组 ${source.groupPath}`;
  return { deployment: "部署", operator: "系统", system: "系统", default: "默认", project: "本项目" }[source.layer];
}

export function bindingTarget(projectId: string, source: ProjectSettingSource): BindingTarget | undefined {
  if (source.layer === "project") return { kind: "project", ref: projectId };
  if (source.layer === "group") return { kind: "group", ref: source.groupPath };
  if (source.layer === "system") return { kind: "system" };
  return undefined;
}

export function credentialValue(setting: ProjectEffectiveSettings["settings"][number] | undefined) {
  const value = setting?.value;
  if (!value || typeof value !== "object") return undefined;
  return value as { agent?: string; status?: "resolved" | "none" | "unavailable"; bindingId?: string };
}

