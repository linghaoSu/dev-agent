import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Pair = {
  reference: string;
  product: string;
  scope: "fixture" | "layout" | "component";
  note: string;
};

// These are independent screenshots. One comes from the exported Open Design
// HTML and one from the live React component running with a synthetic API.
const pairs: Pair[] = [];
for (const theme of ["light", "dark"]) {
  const suffix = theme === "dark" ? "" : "-light";
  const add = (reference: string, product: string, scope: Pair["scope"], note: string) =>
    pairs.push({ reference: "settings-design/" + reference + "-" + theme, product, scope, note });
  for (const section of ["system", "worker", "version"]) {
    add(section, "system-runtime/" + section + "-" + theme, "fixture", "同一部署样本。另核时间格式、焦点框及滚动位置。");
  }
  add(theme === "dark" ? "routes-claude" : "routes", "system-runtime/routes-" + theme, "layout", "同一 Runner 展开，历史绑定条数不同。");
  add("admin-opened", "system-runtime/override-" + theme, "layout", "指定群组 example/studio，产品显示完整来源、时机与审计提示。");
  add("project", "settings/project-settings-" + theme, "layout", "项目名称、来源、权限与技能开关不同。");
  add("project", "settings/project-header-" + theme, "layout", "Vite 应用入口含全局样式。核对多级群组的页头链接和间距，项目名称和角色不同。");
  add("project-codex", "settings/project-credential-" + theme, "layout", "项目 Codex 凭证，实际为自己的绑定。");
  add("project-review", "settings/project-review-" + theme, "layout", "审查视图单行展开，来源与用量折叠状态单独核对。");
  add("ignore", "settings/project-ignore-" + theme, "layout", "忽略规则示例与草稿不同，核对继承、编辑和预览。");
  add("group-collapsed", "groups/group-desktop" + suffix, "layout", "群组名称和上层设置不同。");
  add("group", "groups/group-model-desktop" + suffix, "layout", "已恢复继承，原稿与组件的滚动锚点不同。");
  add("group-route", "groups/group-credential-desktop" + suffix, "layout", "Claude Code 凭证访问方式不同。");
  add("directory-projects", "shell/directory-" + theme, "fixture", "同四个项目，含无路径星标项目 #104。");
  add("prompt", "project-prompt/desktop-edit" + suffix, "component", "独立组件。比较指令编辑区及操作。");
  add("profile", "project-prompt/profile-" + theme, "component", "独立组件。比较画像设置和编辑反馈。");
  add("skill-picker", "slot-bindings/skill-picker-" + theme, "component", "独立组件。修复槽位预填 ui-lab:components，旧值及补充说明不同。选择器与整层保存、撤销需同屏。");
  add("slot-matrix", "slot-bindings/summary" + suffix, "component", "独立组件。逐槽位比对来源和方法。");
  add("extra", "slot-bindings/on-demand-draft" + suffix, "component", "独立组件。按需技能含未提交增删，展开行内显示整层保存、撤销。");
  add("recording-png", "task-recording/desktop-selected" + suffix, "component", "独立详情面板。四步两图，定位第三步。保留失败样本。");
  add("zoom", "task-recording/desktop-preview" + suffix, "component", "独立详情面板。放大截图与焦点返回。");
  add("recording", "task-recording/desktop-video" + suffix, "component", "独立详情面板。同一段 24 秒合成录像，第三步定位到第 16 秒。操作名、会话数量和失败状态不同。");
  if (theme === "light") {
    add("audit", "system-runtime/registry-light", "layout", "不同状态和数量的凭证。");
    add("variables", "system-runtime/variables-light", "layout", "只读变量名和注入提示。");
    add("directory-bound", "shell/directory-bound-light", "fixture", "只看已有绑定的群组。");
    add("resource", "task-recording/desktop-resources-only-light", "component", "独立详情面板。仅有资源，数量不同。");
  }
}

type Diff = (before: string, after: string, bounds: number[], viewport: number[]) =>
  Promise<{ diff: string; [key: string]: unknown }>;

export async function compareSettingsDesktop(root: string, output: string, compare: Diff) {
  const source = "docs/design/settings-desktop/console.html";
  const sha256 = createHash("sha256").update(await readFile(source)).digest("hex");
  const cells = [];
  const screenshot = (file: string) => readFile(join(root, file + ".png")).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  for (const pair of pairs) {
    const [before, after] = await Promise.all([screenshot(pair.reference), screenshot(pair.product)]);
    if (!before || !after) {
      cells.push({ ...pair, status: "missing capture", missing: !before ? pair.reference : pair.product });
      continue;
    }
    const size = (png: Buffer) => [png.readUInt32BE(16), png.readUInt32BE(20)];
    const viewport = size(after);
    if (size(before).join() !== viewport.join()) {
      cells.push({ ...pair, status: "viewport mismatch", viewport, referenceViewport: size(before) });
      continue;
    }
    // An isolated component does not include the sidebar and toolbar. A
    // whole-screen difference would measure the harness, not the component.
    if (pair.scope === "component") {
      cells.push({ ...pair, status: "side by side", viewport });
      continue;
    }
    const bounds = [0, 0, ...viewport];
    const { diff, ...metrics } = await compare(before.toString("base64"), after.toString("base64"), bounds, viewport);
    const file = "settings-" + pair.product.replace("/", "-") + "-diff.png";
    await writeFile(join(output, file), Buffer.from(diff, "base64"));
    cells.push({ ...pair, status: "measured", viewport, bounds, diff: file, ...metrics });
  }
  await writeFile(join(output, "settings-desktop.json"), JSON.stringify({ source, sha256, cells }, null, 2));
  const gaps = cells.filter(cell => cell.status === "missing capture" || cell.status === "viewport mismatch");
  if (gaps.length) {
    const message = gaps.map(({ product, status }) => product + " (" + status + ")").join(", ");
    console.warn("::warning title=桌面对照有缺项::未纳入对照 " + message);
  }
}
