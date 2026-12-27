# 浏览器验证与实时预览

## Docker 评审与 Issue 任务使用内置 Playwright

设置 `PLAYWRIGHT_BROWSER_POLICY` 后，名单内项目的 MR 评审与已批准的 Issue 实施任务可使用内置 Playwright。用 GitLab 数字项目 ID 指定允许访问的 HTTP 或 HTTPS 来源，并填写浏览器发布端可访问的正向代理。

```dotenv
PLAYWRIGHT_BROWSER_POLICY='{"proxyUrl":"http://browser-proxy.example:3128","projectOrigins":{"123":["https://preview.example"]}}'
```

在已启用浏览器的任务内，先执行 `ci-agent-playwright status`。返回的 `allowedOrigins` 列出当前任务允许访问的来源。核对 MR 预览链接的协议、主机和端口，再用 `ci-agent-playwright open <url>` 打开具体页面。工作区内的本机服务返回 200 只能说明服务已启动。浏览器需要单独获准访问该入口。

### MR 评审

部署策略限制 Playwright 可用的项目和网络目标。Docker 和 Substrate 的 MR 评审都需要在「评审设置 → 浏览器视觉验证」开启[触发规则](../guide/console#浏览器视觉验证)，默认关闭，可继承群组或系统设置。临时验收项目可选择「所有 MR」。关闭、未命中规则或使用 `/review --no-integration` 时不分配浏览器。`--integration` 仍需遵循视觉验证设置。

指派评审、更新复审和 `/review` 需要安装支持 Playwright 与任务级 Codex Responses 通道的 Runner。设置 `BROWSER_ARTIFACT_ROOT`，通过服务端网关使用已绑定的 Codex API Key、ChatGPT OAuth 凭据，或使用支持 Responses 的已绑定 Copilot 模型。服务端向 GitLab 核对 MR 仍处于打开状态、源和目标均为当前项目、提交与待评审版本一致。来自其他项目的 MR、无法核实的提交、不支持的凭据和 `/review --no-integration` 都以无浏览器模式继续评审。

评审 Agent 在独立的提交快照和网络模式为 `none` 的一次性容器中运行。原工作区和保留容器可供后续 MR 会话使用。服务端需能访问正向代理，浏览器只允许访问项目授权的来源。MR 只读预览要求启用 GitLab OAuth，每次访问均核对项目 Reporter 权限。

在同项目 MR 上执行 `/review --integration`，指定获准的测试页面。核对浏览器操作记录、项目 Reporter 能否打开预览，以及无权访问项目的已登录用户是否被拒绝。再用 `--no-integration` 复查，确认没有浏览器入口。最后打开 MR 会话，确认原工作区仍可使用。

### 直接实施 Issue

Docker 的这项功能默认关闭。运维人员可在现有 `PLAYWRIGHT_BROWSER_POLICY` 中增加 `directIssueOrigins`。每个项目只能选择本项目 `projectOrigins` 已允许的一个 HTTPS 来源。以下为合成项目示例。

```dotenv
PLAYWRIGHT_BROWSER_POLICY='{"proxyUrl":"http://browser-proxy.example:3128","projectOrigins":{"123":["https://preview.example"]},"directIssueOrigins":{"123":"https://preview.example"}}'
```

启用 GitLab OAuth，设置 `BROWSER_ARTIFACT_ROOT`，使用支持任务级 Responses 通道的 Runner 和已绑定的 Codex API Key 或 ChatGPT OAuth 网关。发起人须有项目 Developer 权限及写入授权。原任务和当前 Issue 均须有 `copilot/planned` 标签。Issue 仍在本项目、处于打开状态、非机密，且当前标签命中已启用的「Issue 标签」规则时才提供浏览器。「所有 MR」不适用于此入口。启动前再次核对授权和规则，撤权时停止已准备好的浏览器任务。

浏览器通过独立容器访问指定的已部署页面。Docker 无法用该入口访问实施工作区里的回环服务。**页面记录只能说明已部署版本的行为**，工作区修改需要单独验证。服务端仍从原任务目录提交修改并创建 Draft MR。实时画面和录制需要项目 Reporter 权限。

要退出试用，请从 `directIssueOrigins` 中移除该项目并按现有流程重载部署配置。新任务不再分配此浏览器。保留原有 `projectOrigins` 即可继续使用 MR 评审和已批准 Issue 的策略。

### 已批准的 Issue 实施

策略名单内的 Docker Issue 实施任务在 Codex 使用已绑定的 API Key、支持 Responses 的作用域内 Copilot 模型，或使用已绑定的原生 ChatGPT OAuth 凭据且服务器可直连模型时，以 `none` 网络模式启动。请安装支持任务私有模型传输的 Runner 镜像。原生 OAuth 要求未设置 `SERVER_EGRESS_PROXY`，并且服务器可通过 TLS 直连 `chatgpt.com:443` 和 `auth.openai.com:443`。隧道校验 TLS 主机名，保留 Codex 与上游之间的 TLS 会话。Docker 上的其他浏览器配置仍需设置 `RUNNER_DOCKER_NETWORK=none`，并确认 Agent 在该模式下可以访问模型服务。

浏览器通过独立的任务 Unix socket 访问正向代理。请在代理上配置目标访问策略。启用 GitLab OAuth 后，任务运行期间可以从详情页打开只读实时预览，把链接分享给已登录用户。完成后的录像继续按项目权限在任务详情页查看。

### 验证 Playwright 部署

使用已批准的临时演练 Issue，以及项目浏览器策略允许访问的测试页面。

1. 让运行中任务的 Agent 执行 `ci-agent-playwright open https://preview.example/check`，将示例 URL 替换为策略允许的测试地址。核对页面打开结果，执行一个能看到效果的操作，保持浏览器开启以便检查实时预览。
2. 从任务详情打开实时预览，并将链接分享给发起人以外的一名已登录用户。确认该用户能看见页面变化，且无法向浏览器输入。再在未登录窗口打开链接及其画面地址，确认两者均无法访问预览。
3. 让 Agent 执行 `ci-agent-playwright end` 并结束任务。在任务详情中核对截图和操作时间线，确认录像可播放。录像沿用任务详情的访问权限。
4. 用另一条任务重复演练，待实时画面出现后取消。确认浏览器已回收、实时画面停止。有任务详情访问权限的用户仍可播放已完成的录像。

## 已批准的 MR 修复完成后核对预览

有独立部署和 Playwright 作业的项目可以在服务端配置以下映射。键是 GitLab 数字项目 ID，值是同一条 MR 流水线上两个不同的作业名。

```dotenv
MR_FIX_PREVIEW_CHECKS='{"123":{"deployJob":"deploy_to_test","playwrightJob":"preview-e2e"}}'
```

Docker 和原生 Substrate 在实施已批准的计划后，最多等待 10 分钟。服务端核对任务产生的新提交、远端源分支、MR 当前提交和流水线提交。浏览器作业必须在部署成功后启动，并以作业名提供非空 JUnit 报告。所有用例通过后，服务端再次核对分支和流水线，再把提交、流水线编号和通过数量写入 MR。缺少作业、跳过测试或超时会使验证失败。远端可能已收到提交，重试前先核对分支。

请用受信任的流水线配置固定部署目标和用例。让测试先核对预览实际运行的版本，再对比同源真实接口与页面结果。登录使用隔离测试账号，仅在受信任的测试环境内提供。不要向不可信的 MR 代码提供登录凭据。服务端只读取 GitLab 作业和报告，不接收预览密码，也无法代替用例核对业务数据。

流水线复验适用于同项目 MR、单独命名的非分片作业，以及源分支提交对应的流水线。两种复验都会拒绝与批准版本相比没有文件变化的提交。保持空配置可沿用原有行为。直接执行的 `--no-plan` 不受影响。

### 推送成功后补做预览验证

GitLab 已确认 MR 最新提交、源分支和文件变化后，若预览检查失败，任务仍显示失败。等部署和失败报告处理结束后，在任务详情点击**仅复验预览**。本次只检查已推送的版本一次，不启动编码助手、不重复审批或推送。预览仍是旧版本时任务保持失败。MR 提交、代次或审批记录发生变化时，需回到当前计划核对。验证通过后，原任务会报告通过的提交和用例数。

### 在分支流水线之外运行 Playwright

只试用一个 MR 时，在项目的套接字策略中添加正整数 `mergeRequestIid`，并保留源分支限制。其他 MR 沿用原流程。省略这个字段时，整个项目都受分支限制。

需要登录时，可使用限制写权限的独立测试分支和受信任主机上的复验进程。此模式无需在分支流水线中增加浏览器作业。每个项目选择一种模式。启用独立复验后，只有精确列出的源分支可以启动批准后的实施任务。

```dotenv
MR_FIX_PREVIEW_CHECKS='{"123":{"sourceBranches":["fix/preview"],"previewUrl":"https://preview.example/project-{iid}/","playwrightSocket":"/run/ci-agent-fix-preview/check.sock"}}'
```

由受信任的构建步骤在 HTML 的 head 中插入 `<meta name="ci-commit-sha" content="FULL_SHA">`，将 `FULL_SHA` 替换为源提交的 40 位小写十六进制值。页面和静态资源一起发布。构建及检查代码须由运维人员控制，不能把任意分支自行声明的版本当作可信证明。

在复验机使用 Node 26 安装锁定版本的浏览器。用普通账号启动进程并启用 Chromium 沙盒。套接字目录仅允许复验进程和服务端访问。使用 Compose 时，将此目录只读挂载到 `server`。检查脚本和凭据均留在复验机，禁止传入服务端、任务容器和分支流水线。

```sh
npm ci --prefix docker/playwright-runtime
node docker/playwright-runtime/node_modules/playwright-core/cli.js install chromium
node scripts/fix-preview-playwright.mjs /run/ci-agent-fix-preview/check.sock /private/checks.mjs
```

运维人员可参照以下合成示例编写检查模块。只开放必需的同源路径。可增加 `async login(page)`，在首次版本匹配后建立短期测试会话。输入凭据前核对准确的登录地址。限制复验机只访问受信域，关闭跟踪记录，不打印会话数据。

并发复验共享同一检查模块。页面引用和接口响应应保存在单次复验内部。例如在 `login(page)` 内创建 `const state = { seen: 0 }`，用当前页面的响应监听器统计目标接口的请求次数，再返回该对象。即使主应用重新加载，也只有这一次的检查与对照回调能收到它。原先只接收 `page` 的检查仍然可用。失败时任务显示出错阶段和固定原因，请在复验机上排查对应步骤，避免把浏览器数据写入任务。

```js
export default {
  123: {
    previewUrl: "https://preview.example/project-{iid}/",
    paths: ["/api/items/"],
    apiPath: "/api/items/",
    async check(page) {
      const response = page.waitForResponse(r => new URL(r.url()).pathname === "/api/items/")
      await page.getByRole("button", { name: "Filter" }).click()
      await response
      await page.getByTestId("results-ready").waitFor()
      return 1
    },
    async compare(page, state, response) {
      const { items, total } = await response.json()
      const names = await page.getByRole("listitem").allTextContents()
      const shown = await page.getByTestId("total").textContent()
      return {
        empty: items.length === 0,
        fieldsMatch: names.length === items.length && names.every((name, i) => name === items[i].name),
        ...(Number.isSafeInteger(total) && { totalMatches: shown === String(total) }),
      }
    },
  },
}
```

共用主应用入口时，把版本标记放在子应用 HTML 中，并在检查模块的项目配置中增加 `revisionPath: "/ui/project-{iid}/"`。复验进程先匿名访问该同源路径，禁止跟随重定向。登录后重新打开入口页面，要求页面通过 fetch 或 XHR 从同一路径加载版本匹配的子应用 HTML。筛选和接口断言放在重新打开页面后执行的检查函数里。只加载了主应用无法通过复验。

同一复验进程中，项目、MR、源分支、提交和预览配置都相同的并发任务，在各自通过授权检查后，可以共用一次匿名 `revisionPath` 查询的版本判断。请求结束即清除结果。遇到重定向、设置 Cookie、私有响应或网络错误，等待中的任务会各自查询。取消一个任务不影响其他任务。每个任务仍独立登录、打开页面、核对登录后的版本并比对业务接口，GitLab 查询也保持独立。

省略 `reuseLoginLanding` 或设为 `false`，保留默认的登录后重新加载。仅当单点登录直接返回同一预览路径，且版本和业务接口请求都在 `login` 返回后发起时，才可设为 `true`。需要同时配置 `revisionPath`、`login`、`apiPath` 和 `compare`。让 `login` 在浏览器提交回跳导航时返回，例如 `await page.waitForURL(目标地址判断函数, { waitUntil: "commit" })`。在 `check` 中等待页面就绪并核对业务数据。返回其他已允许的路径时仍会重新打开预览页。修改模块后需重启复验进程。更改此选项会改变步骤指纹，请用新任务验证变更。

运维人员可在复验机上读取 Unix 套接字响应中的可选 JSON 头 `x-preview-timings`（v1）。各步骤用整数毫秒计时，未执行的步骤省略。字段包括请求校验和授权（`bindingMs`）、浏览器上下文（`browserMs`）、匿名版本探测（`probeMs`）、页面准备（`setupMs`）、首次导航（`navigateMs`）、登录（`loginMs`）、二次导航（`reloadMs`）、页面检查（`checkMs`）、接口对照（`compareMs`）和最终版本核对（`revisionMs`）。接口对照包括等待响应完成和执行对照回调，可能与任务概览中的接口请求耗时重叠。

HTTP 422 时，`failed` 给出失败步骤名，省略 `Ms` 后缀。收到超时错误或达到复验进程的两分钟上限时，另有 `timeout: true`。手动复验的 90 秒预算包含 GitLab 读取时间，调用方提前断开时收不到诊断头。请勿记录浏览器原始报错、地址或凭据。

每次尝试前，服务端重新读取推送后的源分支和 MR。页面版本缺失或滞后会继续等待，最多十分钟，期间不调用 `login`。复验进程每轮使用独立浏览器上下文，阻止第三方请求，每次导航重定向前核对路径。越界导航、提交变化或断言失败会导致任务失败。成功回执沿用匹配的 SHA 和检查数。检查成功且未显式返回数量时计为一项。

### 在任务概览核对预览结果

需要核对业务接口时，在可信检查模块中同时配置 `apiPath` 和 `compare`。路径必须位于同源 `paths` 授权范围内，允许使用 `{iid}`，不含查询参数。完成 `check` 后，复验进程将本轮最后一条路径精确匹配的 fetch 或 XHR 响应交给 `compare(page, state, response)`。请保留原有页面断言，并在页面更新后再读取结果。

升级已配置 `login` 的检查模块时，请将触发业务请求的筛选或刷新移入 `check`。只有 `login` 返回后发起的请求可用于核对。即使较早的请求在登录后才收到响应，也无法代替本次请求。没有新请求时，接口检查失败。未配置 `login` 的项目继续使用本次访问中的响应。

回调只返回布尔值。`empty` 表示接口数据是否为空。能核对哪些内容就返回对应的 `fieldsMatch` 或 `totalMatches`，例如接口未返回总数时省略 `totalMatches`。两项均无法核对、数据为空、接口不可用或任一结果不符时，复验失败。就绪检查会再次确认页面版本。响应内容、业务值和登录信息始终留在复验机。

任务概览展示批准版本、修复提交、预览版本和对照结果。`API #2` 表示匹配授权路径列表的第二项。点击「定位失败步骤」查看原任务的耗时。排队从任务创建计至首次启动，预览准备包含本轮等待构建的时间，接口请求和页面加载可能重叠。未执行与实际耗时为零分开显示。旧验证器或流水线未上报的细项显示为不可用。

构建尚未就绪或版本不符时，等对应提交部署后再点击「仅复验预览」。如果收到 404、访问被拒或数据为空，请分别核对授权路径、测试权限或样例数据。新版会核对原任务的预览目标和检查范围，变化时停止复验。

复验器按需启动 Chromium。每次请求使用独立上下文，断开连接或达到两分钟上限时关闭。所有上下文关闭且空闲一分钟后，复验器释放浏览器进程。其他进行中的复验可继续执行。

只有受信任的服务端可以写入 Unix 套接字。服务端会先核对项目权限、源分支、MR 和提交。缩小试点范围时，可在运维维护的模块中增加 `authorize({ projectId, iid, taskId, sourceBranch, sha, previewUrl, signal })`，仅在命中仍有效的授权时返回 `true`。复验器在创建上下文前进行核对。请求结束后信号即失效。授权数据应保存在项目检出目录之外。

## 迁移到 Playwright 并查看历史录像 {#migration}

任务浏览器仅支持 Playwright。升级后无法恢复或重新启用 Selenium 会话。

1. 升级前先等待旧浏览器任务结束，在「任务详情 → 录制」确认已归档的 MP4 可以播放。将任务记录和 `BROWSER_ARTIFACT_ROOT` 一并备份。新版服务不会从共享录制目录导入原始文件。
2. 停止本部署的旧浏览器和录像容器。从 Compose 启动参数和 `COMPOSE_FILE` 中移除旧 Grid 覆盖文件，清理旧浏览器地址、录像配置和实时预览反向代理路由。保留任务制品目录原有的挂载路径。
3. 按上文配置 Docker 策略，或在 Substrate 配置 Playwright 模板。在每个启用的后端重复同一场景，核对页面交互、只读预览、任务完成后的 WebM 回放和取消时的浏览器回收。

升级后，从原任务的「录制」页签查看已归档的 MP4。回放沿用任务权限和保留期，依赖原有文件仍然可读，无需启动浏览器。
