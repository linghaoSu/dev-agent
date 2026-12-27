import { useRef, useState } from "react";
import { useTaskMessages } from "../../components/task-i18n.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import { readAddonPreview, type AddonPreview, type PreviewResult } from "./addon-preview.ts";

export function AddonPilotTitle() {
  return <>{useTaskMessages().locale === "en" ? "Agent add-ons" : "助手扩展"}</>;
}

export function AddonPilotSection() {
  const en = useTaskMessages().locale === "en";
  const input = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  const [selection, setSelection] = useState<{ serial: number; result?: PreviewResult }>();

  const open = async (file?: File) => {
    const serial = ++sequence.current;
    setSelection(file ? { serial } : undefined);
    if (!file) return;
    const result = await readAddonPreview(file);
    if (sequence.current === serial) setSelection({ serial, result });
  };
  const result = selection?.result;
  return <section id="system-addons" className="runtime-panel" tabIndex={-1}>
    <div className="runtime-heading"><h3><AddonPilotTitle /></h3></div>
    <div className="runtime-surface">
      <div className="runtime-line addon-tools">
        <div><strong>{en ? "Setup and project pilot" : "接入与项目试点"}</strong>
          <small>{en ? "Open a redacted CLI preview locally. Keep registry files, credentials and build receipts on the deployment host."
            : "只在本页读取 CLI 导出的脱敏预览。请勿选择注册配置、凭证或构建回执。"}</small></div>
        <input type="file" accept=".json,application/json" hidden ref={input} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void open(file);
        }} />
        {selection && <button type="button" className="btn" data-testid="addon-clear" onClick={() => void open()}>
          {en ? "Clear" : "清除"}</button>}
        <button type="button" className="btn btn-primary" onClick={() => input.current?.click()}>
          {en ? "Open preview file" : "打开预览文件"}</button>
      </div>
      <details className="addon-guide">
        <summary>{en ? "How to export a preview" : "如何生成预览文件"}</summary>
        <p>{en ? "On the deployment host, set ADDON_ID and check the proposed declaration in CODING_AGENT_ADDONS. Pin the reviewed image by SHA-256. For upgrades, add --previous-stdin before --preview-json and supply the previous registry on stdin."
          : "在部署端设置 ADDON_ID，检查 CODING_AGENT_ADDONS 中的扩展声明。用 SHA-256 锁定已审核的镜像。升级时在 --preview-json 前加上 --previous-stdin，从标准输入读取旧配置。"}</p>
        <code>node --import tsx src/check-coding-agent-addons.ts --preview-json &gt; addon-preview.json</code>
        <p>{en ? "For one project, use the helper in the agent add-ons operations guide. It compares the project and proposed release with an approved build record. Open the export only after the check succeeds."
          : "单项目试点请使用扩展运维文档中的预览命令，指定项目并用已审核的构建回执核对版本。检查成功后再打开导出文件。"}</p>
        <code>preview_addon_pilot --preview-json &gt; addon-preview.json</code>
      </details>
      {selection && !result && <p className="runtime-note" role="status">{en ? "Reading preview…" : "正在读取预览…"}</p>}
      {result && ("value" in result ? <Preview key={selection?.serial} value={result.value} en={en} />
        : <InlineNotice tone="error" className="addon-message">
          {result.field === "file"
            ? en ? "Choose a valid CLI preview JSON file up to 16 KiB." : "请选择有效的 CLI 预览 JSON 文件，大小不超过 16 KiB。"
            : en ? "Invalid preview. Check " + result.field + " on the deployment host and export again."
              : "预览无效。请在部署端检查 " + result.field + " 并重新导出。"}
        </InlineNotice>)}
    </div>
  </section>;
}

type Login = AddonPreview["login"][number];
type Pilot = NonNullable<AddonPreview["pilot"]>;
type PreviewProps = { value: AddonPreview; en: boolean };

function Preview({ value, en }: PreviewProps) {
  const [login, setLogin] = useState<Login>(value.login[0]);
  const [checked, setChecked] = useState(false);
  const { pilot, operations, stable } = value;
  const labels = en ? { interactive: "Interactive login", apikey: "API key", json: "JSON import" }
    : { interactive: "交互式登录", apikey: "API 密钥", json: "JSON 导入" };
  const guidance = {
    interactive: en ? "dev-agent-addon auth login · Complete device authorization in My credentials."
      : "dev-agent-addon auth login · 在「我的凭证」完成设备授权。",
    apikey: en ? "auth.json · apiKey. Only the owner enters the key in My credentials."
      : "auth.json · apiKey。仅由凭证所有者在「我的凭证」填写。",
    json: en ? "auth.json · Import an object with nonempty string values in My credentials."
      : "auth.json · 在「我的凭证」导入对象，每个值都应为非空字符串。",
  };
  const nativeField = value.id === "addon-agy" ? "substrateGeminiImage" : "substrateAnthropicImage";
  const current = en ? { none: "No pilot declared", enabled: "Declared active", withdrawn: "Declared withdrawn" }
    : { none: "当前未声明试点", enabled: "声明已启用", withdrawn: "声明已撤回" };
  return <div data-testid="addon-preview">
    <div className="addon-row">
      <strong>{value.id}</strong>
      <label>{en ? "Login method" : "登录方式"}
        <select value={login} onChange={event => {
          setLogin(event.currentTarget.value as Login);
          setChecked(false);
        }}>
          {value.login.map(method => <option key={method} value={method}>{labels[method]}</option>)}
        </select>
      </label>
      <span data-testid="addon-login-guide" role="status">{guidance[login]}</span>
    </div>
    {pilot && <div className="addon-row">
      <strong>{en ? "Project #" : "项目 #"}{pilot.projectId}</strong>
      <span>{en ? "Commit" : "提交"} <code>{pilot.commit}</code></span>
      <span>{current[pilot.current]}</span>
    </div>}
    <ReleaseTable value={value} en={en} />
    {!value.explicitService && <InlineNotice className="addon-message" tone="warning">
      {en ? "A pilot requires an explicit serviceId. Changing this field affects existing credentials."
        : "试点需要在扩展声明中明确填写 serviceId。修改该字段会影响现有凭证。"}
    </InlineNotice>}
    {!operations.includes("review") && <InlineNotice className="addon-message" tone="warning">
      {en ? "For review pilots, include review in operations." : "评审试点需要在 operations 中声明 review。"}
    </InlineNotice>}
    <p className="runtime-note">{!stable.substrate
      ? en ? "For native review, set " + nativeField + " to an approved image digest."
        : "如需原生评审，请在扩展声明中为 " + nativeField + " 配置已审核的镜像摘要。"
      : en ? "Native review requires a matching project route, model and gateway credential. Scoped terminal roles are checked separately."
        : "原生评审还需匹配项目路由、模型和网关凭证。项目专用终端角色单独核对。"}</p>
    {pilot ? <>
      <Impact pilot={pilot} en={en} />
      <div className="addon-row">
        <label><input type="checkbox" checked={checked} onChange={event => setChecked(event.currentTarget.checked)} />
          {en ? "I checked the project, commit, image digests, impact and login methods" : "已核对项目、提交、镜像摘要、影响范围及登录方式"}
          <strong>{value.login.map(method => labels[method]).join(en ? ", " : "、")}</strong>
        </label>
        {checked && <div data-testid="addon-confirm-guide">
          {en ? "Repeat the live CLI check, then use its confirmation hash. This page makes no changes."
            : "请在部署端重新核验，使用本次命令行返回的确认值。页面不会更改部署。"}{" "}
          <code>preview_addon_pilot --confirm "$REVIEW_HASH"</code>
        </div>}
      </div>
      <details className="addon-guide" data-testid="addon-withdrawal">
        <summary>{en ? "Withdraw the pilot" : "撤回试点"}</summary>
        <p>{en ? "Set pilot.enabled=false on Server and Worker. New claims use the stable release. Keep both releases until pinned work and retained sessions end. Compatible bindings remain. Revoking access blocks new launches."
          : "在 Server 和 Worker 同步设置 pilot.enabled=false。之后首次领取的评审使用稳定版。请保留两版镜像直到已锁定任务和会话结束。兼容绑定保留，撤销授权将阻止新任务使用它。"}</p>
      </details>
    </> : <p className="runtime-note">{en ? "Declaration only. To compare releases for a test project, export a new preview with --pilot-stdin."
      : "此文件只含扩展声明。若要对照测试项目的两个版本，请加上 --pilot-stdin 重新导出预览。"}</p>}
  </div>;
}

function Digest({ value, en }: { value: string | null; en: boolean }) {
  if (!value) return <>{en ? "Undeclared" : "未声明"}</>;
  return <details><summary><code>{value.slice(0, 17)}…</code></summary><code>{value}</code></details>;
}

function ReleaseTable({ value, en }: PreviewProps) {
  const { operations, stable, pilot } = value;
  const names = en ? { review: "Review", implementation: "Implementation", session: "Sessions" }
    : { review: "评审", implementation: "实施", session: "会话" };
  return <div className="runtime-table"><table>
    <thead><tr>
      <th>{en ? "Declared operations" : "执行端及声明能力"}</th>
      <th>{en ? "Stable digest" : "稳定版摘要"}</th>
      {pilot && <><th>{en ? "Pilot digest" : "试点版摘要"}</th><th>{en ? "Pinned reviews" : "已锁定评审"}</th></>}
    </tr></thead>
    <tbody>{(["docker", "substrate"] as const).map(backend => {
      const pins = pilot?.impact?.pins.filter(pin => pin.backend === backend);
      const native = operations.includes("review") && stable.substrate;
      return <tr key={backend}>
        <th scope="row">{backend === "docker" ? "Docker" : "Substrate"}
          <small>{backend === "docker" ? operations.map(operation => names[operation]).join(en ? ", " : "、")
            : native ? names.review : en ? "Review unavailable" : "评审不可用"}</small>
        </th>
        <td><Digest value={stable[backend]} en={en} /></td>
        {pilot && <>
          <td><Digest value={pilot.candidate[backend]} en={en} /></td>
          <td>{!pins ? en ? "Unknown" : "未知" : !pins.length ? en ? "No matching pins" : "无匹配记录"
            : pins.map(pin => <div key={pin.digest}>
              {stable[backend] === pilot.candidate[backend] ? en ? "Shared digest" : "相同摘要"
                : pin.digest === stable[backend] ? en ? "Stable" : "稳定版" : en ? "Pilot" : "试点版"} {pin.count}
            </div>)}</td>
        </>}
      </tr>;
    })}</tbody>
  </table></div>;
}

function Impact({ pilot, en }: { pilot: Pilot; en: boolean }) {
  const { impact } = pilot;
  const unknown = en ? "Unknown" : "未知";
  return <>
    <div className="addon-row" data-testid="addon-impact">
      <span>{en ? "Direct project bindings" : "项目直接绑定"} <strong>{impact?.projectBindings ?? unknown}</strong></span>
      <span>{en ? "Waiting for first claim" : "待首次领取"} <strong>{impact?.waiting ?? unknown}</strong></span>
      <span>{en ? "Claimed or pinned" : "已领取或锁定"} <strong>{impact?.protected ?? unknown}</strong></span>
    </div>
    {!impact && <InlineNotice className="addon-message" tone="warning">
      {en ? "Offline export. Recheck bindings and reviews with database access before switching."
        : "离线预览未统计绑定和任务。切换前请在部署端连接数据库重新核对。"}
    </InlineNotice>}
    <p className="runtime-note">{en ? "Only assigned initial reviews and /review switch at first claim when both project ID and path match. Existing claims keep their release. Pin counts include only matching digests. Direct bindings exclude group and system records. Authorization still applies."
      : "仅项目 ID 和路径匹配的指派首评和 /review 在首次领取时切换。已领取的任务沿用原版。分版统计只含匹配摘要。直接绑定不含群组或系统绑定，权限仍需校验。"}</p>
  </>;
}
