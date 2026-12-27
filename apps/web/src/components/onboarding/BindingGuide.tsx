import { useContext } from "react";
import type { AgentName } from "@ci-agent/shared";
import type { CredentialBinding, CredentialView } from "../../api.ts";
import { labelForAgent } from "../shared.ts";
import { TaskLocaleContext } from "../task-i18n.ts";
import { GuideStep, useGuide } from "./Guide.tsx";

export function BindingGuide({ runner, defaultAgent, bindings, candidates, effective, inherited, currentUserId, available, distributed }: {
  runner: AgentName; defaultAgent?: AgentName; bindings: CredentialBinding[]; candidates: CredentialView[];
  effective?: CredentialBinding; inherited: boolean; currentUserId?: number;
  available: boolean; distributed: boolean;
}) {
  const guide = useGuide();
  const en = useContext(TaskLocaleContext) === "en";
  if (!guide) return null;
  const name = labelForAgent(runner);
  const selectedId = !guide.agent || guide.agent === runner ? guide.credentialId : undefined;
  const bound = selectedId && bindings.find(item => item.credentialId === selectedId);
  const candidate = candidates.find(item => item.verifiedOk && !item.copilotPending && (!selectedId || item.id === selectedId));
  const check: [string, () => void] = [en ? "Check readiness" : "回到接入页", () => guide.visit("connection")];
  const personal: [string, () => void] = [en ? "My credentials" : "我的凭证", () => {
    const compatibleId = bound || candidates.some(item => item.id === selectedId) ? selectedId : undefined;
    guide.select(runner, compatibleId ?? (effective?.ownerGitlabUserId === currentUserId ? effective?.credentialId : undefined));
    guide.visit("credentials");
  }];
  const isDefault = runner === defaultAgent;
  if (!available) return <GuideStep stage={5} target="#credentials .runner-route"
    title={en ? "Agent not installed" : "Agent 尚未安装"}
    description={en ? "Ask an administrator to check the addon configuration. Existing bindings are still shown."
      : "请联系管理员核对扩展配置。现有绑定可保留，无需重新填写密钥。"} />;
  if (inherited && !bound) return <GuideStep stage={10} target="#credentials .credential-inherited-head"
    title={en ? "Check the inherited credential" : "核对继承的凭证"}
    description={en ? "A group or system fallback is active. Check its verification on the connection page before adding a project credential."
      : "当前使用群组或系统的兜底凭证。请返回接入页确认验证状态，已可用时无需重复添加。"}
    action={check} link={personal} />;
  if (distributed && bindings.length) return <GuideStep stage={10} target="#credentials .credential-distribution-bar"
    title={en ? "Check the distribution policy" : "核对凭证分配策略"}
    description={en ? "The server selects a credential from the pool for each task. Check the project preview and then verify the actual task's credential source."
      : "服务端按负载分布策略为每次任务选择凭证。请先在接入页核对项目预览，运行后再看任务实际使用的凭证来源。"}
    action={check} />;
  if (bound && bound !== effective) return <GuideStep stage={10} target="#credentials .runner-route"
    title={en ? "Bound, but not effective" : "已绑定，尚未生效"}
    description={en ? `${bound.label} is not the current ${name} credential. Check model mapping, quota, priority and inherited sources before changing the route.`
      : `${bound.label} 尚未成为 ${name} 的生效凭证。先核对模型映射、额度、主备顺序和继承来源，再决定是否切换。`}
    action={check} />;
  if (effective) {
    const verified = effective.verifiedOk && (effective.effectiveForAgents?.includes(runner) ?? effective.effective)
      && effective.quotaState !== "exhausted" && effective.quotaState !== "reserved";
    if (verified) return <GuideStep stage={10} target="#credentials .credential-order" align="start"
      title={en ? "Check the effective credential" : "检查「当前生效」"}
      description={en ? `Confirm that ${effective.label} is effective for ${name}. ${isDefault ? "Recheck first-review readiness." : "This binding does not change the project's default Agent."}`
        : `请核对 ${name} 的生效凭证 ${effective.label}。${isDefault ? "回到接入页重新检查首评就绪状态。" : "此绑定不会更改项目的默认 Agent，请另行核对默认配置。"}`}
      action={check} />;
    if (!candidate) return <GuideStep stage={8} target="#credentials .credential-order"
      title={en ? "Check verification and quota" : "核对验证结果和额度"}
      description={en ? "A binding alone does not establish readiness. The owner can verify it under My credentials. Do not share keys."
        : "仅有绑定还不能确认可用。请凭证所有者在「我的凭证」中验证，确认额度和状态。无需传递密钥。"}
      action={effective.ownerGitlabUserId === currentUserId ? personal : check} access />;
  }
  if (candidate) return <GuideStep stage={9} target={`#credentials [data-testid="runner-credential-${runner}"]`} align="start"
    title={en ? "Selection saves immediately" : "选中后立即保存"}
    description={en ? `Choose ${candidate.label} for ${name} only if you intend to share its quota with tasks in project #${guide.projectId}. Check any required model mapping and confirm the effective binding.`
      : `请确认项目 #${guide.projectId} 与 ${name}。仅在愿意共享额度时选择 ${candidate.label}。如需模型映射，请按提示配置，再核对生效凭证。`}
    link={personal} />;
  return <GuideStep stage={5} target="#credentials .runner-route-controls a[href='/settings/credentials']" side="left"
    title={en ? `Check your ${name} credentials` : `检查 ${name} 凭证`}
    description={en ? "Open My credentials to add or verify a compatible authorization. Return to this project to bind it."
      : "暂未找到可直接绑定的已验证凭证。点击「我的凭证」添加或验证匹配的授权，再回到此项目绑定。"}
    action={personal} />;
}

export function BindingStatusGuide({ mapping, error, open }: { mapping?: boolean; error?: boolean; open?: () => void }) {
  const en = useContext(TaskLocaleContext) === "en";
  if (mapping) return <GuideStep stage={9} target=".route-mapping-dialog .route-mapping-field" side="right"
    title={en ? "Check model mapping" : "检查模型映射"}
    description={en ? "Choose the required models. Save the mapping yourself, then check which binding is effective."
      : "按要求填写模型，确认后自行保存映射，再核对当前生效的绑定。"} />;
  if (error) return <GuideStep stage={5} target="#credentials h3" access
    title={en ? "Unable to confirm routing" : "暂时无法确认凭证路由"}
    description={en ? "Check the error, authorization and project permissions. Refresh the status before making further changes."
      : "请检查失败原因、登录授权和项目权限。重新读取状态后再决定是否修改。"} />;
  return <GuideStep stage={5} target="#credentials h3"
    title={en ? "Choose the Agent" : "选择对应的 Agent"}
    description={en ? "Check the default Agent and open its credential row. Selecting a credential saves it immediately."
      : "先核对默认 Agent，展开对应的凭证行。选择凭证后会立即保存。"}
    action={open ? [en ? "Open credential row" : "展开凭证行", open] : undefined} />;
}
