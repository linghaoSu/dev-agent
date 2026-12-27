import { changeConsoleLanguage, useConsoleLanguage, useTaskMessages } from "./task-i18n.ts";

export function ConsoleLanguageSelect() {
  const choice = useConsoleLanguage();
  const en = useTaskMessages().locale === "en";
  return <select aria-label={en ? "Console language" : "界面语言"} className="agent-select console-language"
    value={choice} onChange={event => changeConsoleLanguage(event.currentTarget.value)}>
    <option value="browser">{en ? "Follow browser" : "跟随浏览器"}</option>
    <option value="zh-CN" lang="zh-CN">简体中文</option>
    <option value="en" lang="en">English</option>
  </select>;
}
