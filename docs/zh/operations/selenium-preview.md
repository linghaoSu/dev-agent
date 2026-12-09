# 浏览器验证与实时预览

## Docker 和 AX Issue 任务使用内置 Playwright

设置 `PLAYWRIGHT_BROWSER_POLICY` 后，名单内项目的 Issue 实施任务使用内置 Playwright。用 GitLab 数字项目 ID 指定允许访问的 HTTP 或 HTTPS 来源，并填写浏览器发布端可访问的正向代理。

```dotenv
PLAYWRIGHT_BROWSER_POLICY='{"proxyUrl":"http://browser-proxy.example:3128","projectOrigins":{"123":["https://preview.example"]}}'
```

策略名单内的 Docker Issue 实施任务在 Codex 使用已绑定的 API Key、支持 Responses 的作用域内 Copilot 模型，或使用已绑定的原生 ChatGPT OAuth 凭据且服务器可直连模型时，以 `none` 网络模式启动。请安装支持任务私有模型传输的 Runner 镜像。原生 OAuth 要求未设置 `SERVER_EGRESS_PROXY`，并且服务器可通过 TLS 直连 `chatgpt.com:443` 和 `auth.openai.com:443`。隧道校验 TLS 主机名，保留 Codex 与上游之间的 TLS 会话。Docker 上的其他浏览器配置仍需设置 `RUNNER_DOCKER_NETWORK=none`，并确认 Agent 在该模式下可以访问模型服务。

浏览器通过独立的任务 Unix socket 访问正向代理。请在代理上配置目标访问策略。启用 GitLab OAuth 后，任务运行期间可以从详情页打开只读实时预览，把链接分享给已登录用户。完成后的录像继续按项目权限在任务详情页查看。

混合部署可在 `RUNNER_AX_PROJECTS` 中按数字 ID 列出策略包含的全部项目，使 Playwright 在 AX 生效，同时保留 Docker 当前的网络。在 AX 灰度项目中，已经固定为 Docker 路由的任务仅在部署的 Docker 网络为 `none` 时使用 Playwright。

启用普通 AX 原生 Issue 实施时，请使用按镜像摘要固定的 AX Runner。设置 `AX_SOCKS_PROXY_FILE` 后，独立发布 Actor 使用该 SOCKS 入口，并按项目浏览器策略限制 HTTP 请求和 HTTPS 隧道的目标。使用 `socks5://` 时，AX 优先使用服务端解析出的 IPv4 地址，并保留原始 HTTP 主机名和 TLS 主机名。使用 `socks5h://` 时，由代理解析域名。请在 AX 出站策略中允许 Actor 访问 SOCKS 入口，并在 SOCKS 代理上放行所需前端。未设置此文件时，发布端使用 `PLAYWRIGHT_BROWSER_POLICY` 中的正向代理。浏览器每运行一次，会在 Agent 的工位之外占用一个 AX 工位。开启任务控制的 AX 任务走独立执行路径。

### 验证 Playwright 部署

使用已批准的临时演练 Issue，以及项目浏览器策略允许访问的测试页面。对照 Docker 和 AX 时，两端使用相同的页面和操作，并在各自的任务详情中确认实际运行后端。

1. 让运行中任务的 Agent 执行 `ci-agent-playwright open https://preview.example/check`，将示例 URL 替换为策略允许的测试地址。核对页面打开结果，执行一个能看到效果的操作，保持浏览器开启以便检查实时预览。
2. 从任务详情打开实时预览，并将链接分享给发起人以外的一名已登录用户。确认该用户能看见页面变化，且无法向浏览器输入。再在未登录窗口打开链接及其画面地址，确认两者均无法访问预览。
3. 让 Agent 执行 `ci-agent-playwright end` 并结束任务。在任务详情中核对截图和操作时间线，确认录像可播放。录像沿用任务详情的访问权限。
4. 用另一条任务重复演练，待实时画面出现后取消。确认浏览器已回收、实时画面停止。有任务详情访问权限的用户仍可播放已完成的录像。

## Selenium Grid

Agent 需要复现浏览器行为时，可部署 Selenium Grid。`SELENIUM_REMOTE_URL` 指向 Runner 能访问的 WebDriver 地址。接入实时预览服务时，使用 `SELENIUM_PREVIEW_URL` 配置预览地址。Runner 和浏览器查看者可能使用不同网络。

### 验证 Selenium Grid 部署

1. 在 Runner 中运行 `ci-agent-selenium status`，确认 Grid 就绪。
2. 用 `ci-agent-selenium start https://example.com` 打开获准的测试页面。
3. 核对任务能正常浏览，以及预期的查看者能打开已配置的实时预览。分别核对网络连通和访问权限。
4. 验证后关闭浏览器会话。截图和录制按部署的制品访问范围保存。

沿用部署的预览和录制访问控制。Runner 设置见[环境变量](./environment-variables)。
