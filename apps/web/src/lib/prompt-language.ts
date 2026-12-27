import type { PromptLanguage, PromptLanguageSettings } from "@ci-agent/shared";
import type { TaskLocale } from "../components/task-i18n.ts";

export const promptLanguageLabels: Record<TaskLocale, Record<PromptLanguage, string>> = {
  "zh-CN": { "zh-CN": "简体中文", en: "English", none: "无语言偏好" },
  en: { "zh-CN": "Simplified Chinese", en: "English", none: "No language preference" },
};

export function promptLanguageOrigin(source: PromptLanguageSettings["effective"]["source"], locale: TaskLocale) {
  if (locale === "en") return source.layer === "group" ? "Group " + source.groupPath :
    source.layer === "project" ? "This project" : source.layer === "system" ? "Platform" : "Platform default";
  return source.layer === "group" ? "群组 " + source.groupPath :
    source.layer === "project" ? "本项目" : source.layer === "system" ? "平台" : "平台默认";
}

export function promptLanguageDetail({ value, source }: PromptLanguageSettings["effective"], locale: TaskLocale) {
  const origin = promptLanguageOrigin(source, locale);
  if (locale === "en") return "From " + origin + (value === "none" ? " · No language instruction added" : "");
  return "来源为" + origin + (value === "none" ? " · 未注入语言指令" : "");
}
