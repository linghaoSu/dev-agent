import type { PromptLanguage, PromptLanguageSettings } from "@ci-agent/shared";

export const promptLanguageLabels: Record<PromptLanguage, string> = {
  "zh-CN": "简体中文", en: "English", none: "无语言偏好",
};

export function promptLanguageOrigin(source: PromptLanguageSettings["effective"]["source"]) {
  return source.layer === "group" ? "群组 " + source.groupPath :
    source.layer === "project" ? "本项目" : source.layer === "system" ? "平台" : "平台默认";
}

export function promptLanguageDetail({ value, source }: PromptLanguageSettings["effective"]) {
  return "来源为" + promptLanguageOrigin(source) + (value === "none" ? " · 未注入语言指令" : "");
}
