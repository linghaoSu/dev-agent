import { useContext, useEffect } from "react";
import { isCodingAgentAddon, type AgentName } from "@ci-agent/shared";
import type { CredentialView } from "../../api.ts";
import { addonLoginMethods, CodingAgentAddons, useAgentNames } from "../../coding-agent-addons.ts";
import { credentialMatchesRunner } from "../CredentialBindingsSection.tsx";
import { labelForAgent } from "../shared.ts";
import { TaskLocaleContext } from "../task-i18n.ts";
import { GuideStep, useGuide } from "./Guide.tsx";

export function suggestedCredential(rows: CredentialView[], agent?: AgentName, id?: string, verify?: boolean) {
  if (id) return rows.find(row => row.id === id);
  const matching = rows.filter(row => !agent || credentialMatchesRunner(row, agent));
  // After a reload the chosen credential ID is deliberately gone. Never silently
  // substitute a different verified credential for an interrupted verification.
  if (verify) return matching.length === 1 ? matching[0] : undefined;
  return matching.find(row => !row.disabledReason && !row.copilotPending && row.verifiedOk)
    ?? matching.find(row => !row.readOnlyMigrated && (!row.disabledReason || row.copilotPending));
}

export function PersonalGuide({ canWrite, unavailable, open }: {
  canWrite: boolean; unavailable: boolean; open: () => void;
}) {
  const en = useContext(TaskLocaleContext) === "en";
  const guide = useGuide();
  const addons = useContext(CodingAgentAddons);
  if (guide && isCodingAgentAddon(guide.agent) && !addonLoginMethods(addons.find(item => item.id === guide.agent)).length) {
    return <GuideStep stage={6} target=".cred-section .cred-head" access
      title={en ? "No supported sign-in method" : "暂无可用的登录方式"}
      description={en ? "Ask an administrator to check the Agent's sign-in configuration. Keep your existing credentials and bindings."
        : "请联系管理员核对 Agent 的登录配置。保留现有凭证和绑定，无需填写密钥。"} />;
  }
  if (unavailable) return <GuideStep stage={6} target=".cred-section .settings-card" access
    title={en ? "Credentials unavailable" : "暂时无法读取凭证"}
    description={en ? "Check GitLab access and retry the list. Your project is saved for later." : "请检查 GitLab 登录状态并重试。引导会保留当前项目。"} />;
  if (!canWrite) return <GuideStep stage={6} target=".cred-reauthorize" access align="end"
    title={en ? "GitLab authorization required" : "需要提升 GitLab 授权"}
    description={en ? "To manage personal credentials, authorize the required GitLab scopes. You can resume after returning."
      : "添加或验证个人凭证前需要提升 GitLab 授权。授权返回后可继续引导。"} />;
  if (guide?.verify) return <GuideStep stage={8} target=".cred-section .credential-list" align="end"
    title={en ? "Resume verification" : "继续验证原凭证"}
    description={en ? "Check the Agent and label. Verify the original credential on its row, or create a new one if it has been removed."
      : "核对 Agent 和凭证名称，在原凭证行继续验证。若已移除，请重新添加。"}
    link={[en ? "New credential" : "新建凭证", open]} />;
  return <GuideStep stage={6} target=".cred-actions .btn-primary" align="end"
    title={en ? "Add a personal credential" : "添加个人凭证"}
    description={en ? "Choose a credential source and a sign-in method supported by the Agent. Only enter secrets in the credential form."
      : "先选凭证来源，再按 Agent 支持的方式登录。密钥只填入凭证表单，引导不会读取或记录。"}
    action={[en ? "New credential" : "新建凭证", open]} />;
}

export function FormGuide({ agent, kind, unsupported }: {
  agent: AgentName; kind: "interactive" | "oauth" | "apikey" | "copilot" | "custom"; unsupported?: boolean;
}) {
  const en = useContext(TaskLocaleContext) === "en";
  const addon = useContext(CodingAgentAddons).find(item => item.id === agent);
  const name = addon?.displayName ?? labelForAgent(agent);
  if (unsupported) return <GuideStep stage={7} target=".cred-dialog .cred-step select" side="right"
    title={en ? "No supported sign-in method" : "暂无可用的登录方式"}
    description={en ? "Check this Agent's declared sign-in methods with your administrator. Existing bindings remain visible."
      : "请管理员检查扩展声明的登录方式，已有绑定仍可查看。"} />;
  const target = ".cred-dialog .cred-step .segmented";
  if (kind === "interactive") return <GuideStep stage={7} target={target} side="right"
    title={en ? `Sign in to ${name}` : `使用 ${name} 交互式登录`}
    description={en ? "Enter a label and choose Save and sign in. Follow the terminal prompts, authorize in your browser, then return and finish verification."
      : "填好名称，点击「保存并登录」。根据终端提示在浏览器完成授权，再回到终端点击「完成并验证」。"} />;
  if (kind === "custom" || kind === "copilot") return <GuideStep stage={7} target=".cred-dialog .cred-step select" side="right"
    title={kind === "copilot" ? "GitHub Copilot" : (en ? "Custom provider" : "自定义 Provider")}
    description={kind === "copilot" ? (en ? "Name this authorization and connect to GitHub. Return after authorizing the device. Check the model mapping for Codex or Claude Code when binding."
      : "填写名称并连接 GitHub，完成设备授权后返回。绑定时请核对 Codex 或 Claude Code 的模型映射。")
      : (en ? "Choose the protocol, enter the endpoint and key in the form, and verify after saving. Check the model mapping for your Agent."
        : "选择协议，在表单中填写端点和密钥，保存后验证。请核对对应 Agent 的模型映射。")} />;
  const method = kind === "oauth" ? (en ? "Sign-in JSON" : "登录产物 JSON") : agent === "addon-agy" ? "Gemini API Key" : "API Key";
  return <GuideStep stage={7} target={target} side="right" title={`${name} · ${method}`}
    description={en ? `Enter a name and put the ${method} only in the Content field. Save, then verify the credential on its row.`
      : `填写名称，将 ${method} 只填在「内容」栏。保存后在对应的凭证行点击「验证」。`} />;
}

export function AuthorizationGuide({ device }: { device: boolean }) {
  const en = useContext(TaskLocaleContext) === "en";
  return <GuideStep stage={7} target={device ? ".cred-device h4" : ".login-dialog .cred-acts"} side="right"
    title={en ? "Finish authorization" : "完成授权"}
    description={device ? (en ? "Authorize on GitHub and return to check the result. Do not share the device code."
      : "请在 GitHub 完成授权，回到这里查看结果。不要分享设备码。")
      : (en ? "Use the terminal to sign in. After authorization, finish and verify. Closing this guide leaves the login session running."
        : "根据终端提示登录。授权完成后点击「完成并验证」。暂停引导不会结束登录会话。")} />;
}

export function RowGuide({ row, primary, open }: {
  row: CredentialView; primary: "verify" | "login" | "copilot" | "audit"; open: () => void;
}) {
  const guide = useGuide();
  const en = useContext(TaskLocaleContext) === "en";
  const compatible = useAgentNames().filter(item => credentialMatchesRunner(row, item));
  // Until a project is chosen, let its effective default decide which row to open.
  // Previewing a draft or supporting several runners does not select an Agent.
  const requested = guide?.agent;
  const agent = guide?.projectId
    ? compatible.find(item => item === requested) ?? (compatible.length === 1 ? compatible[0] : undefined)
    : undefined;
  const supported = compatible.length > 0;
  useEffect(() => {
    if (guide && supported && (guide.verify || !row.verifiedOk)) guide.select(agent, row.id, row.verifiedOk ? undefined : true);
  }, [guide, agent, supported, row.id, row.verifiedOk]);
  if (!guide) return null;
  const target = `[data-testid="cred-row-${CSS.escape(row.id)}"]`;
  if (row.verifiedOk && !row.disabledReason && !row.copilotPending && supported) {
    const runner = agent ? labelForAgent(agent) : (en ? "the project's default Agent" : "项目默认 Agent");
    const provider = row.method !== "oauth" && row.method !== "apikey";
    return <GuideStep stage={8} target={target} title={en ? "Personal credential verified" : "个人凭证已验证"}
      description={(en ? `${row.label} passed verification. Check the effective credential for ${runner} before adding another.`
        : `${row.label} 已通过验证。先核对 ${runner} 的生效凭证，已有可用授权时无需重复添加。`)
        + (provider ? (en ? " Check this Agent's model mapping separately." : "请另行核对该 Agent 的模型映射。") : "")}
      action={[guide.projectId ? (en ? "Back to project" : "回到项目设置") : (en ? "Choose project" : "选择项目"), () => {
        guide.select(agent, row.id);
        guide.visit(guide.projectId ? "binding" : "projects");
      }]}
      link={[en ? "New credential" : "新建其他凭证", open]} />;
  }
  const hint = !supported || primary === "audit"
    ? (en ? "Check which Agents and sign-in methods are available, or create another credential."
      : "请核对当前已安装的 Agent 和可用授权方式，或新建其他凭证。")
    : primary === "copilot" ? (en ? "Complete or restart GitHub authorization on this row." : "在本行完成或重新发起 GitHub 授权。")
      : primary === "login" ? (en ? "Sign in again on this row, then finish and verify." : "点击本行的「交互登录」重新授权，再完成验证。")
        : (en ? "Use Verify on this row. If it fails, check the reason and retry. An unverified credential is not ready for the guide."
          : "请点击本行的「验证」。失败时先查看原因，修复后再重试。验证通过后再绑定。");
  return <GuideStep stage={8} target={target} align="end"
    title={en ? "Verify this credential" : "确认这份授权可用"} description={hint}
    link={[en ? "New credential" : "新建其他凭证", open]} />;
}
