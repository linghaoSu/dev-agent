# 浏览器验证与实时预览

## Docker 和 AX Issue 任务使用内置 Playwright

设置 `PLAYWRIGHT_BROWSER_POLICY` 后，名单内项目的 Issue 实施任务使用内置 Playwright。用 GitLab 数字项目 ID 指定允许访问的 HTTP 或 HTTPS 来源，并填写浏览器发布端可访问的正向代理。

```dotenv
PLAYWRIGHT_BROWSER_POLICY='{"proxyUrl":"http://browser-proxy.example:3128","projectOrigins":{"123":["https://preview.example"]}}'
```

启用此策略的 Docker 部署必须配置 `RUNNER_DOCKER_NETWORK=none`。浏览器通过该任务的 Unix socket 访问正向代理。请先确认 Agent 在此网络配置下仍可使用受支持的方式访问模型和 Git 服务。请在代理上配置目标访问策略。启用 GitLab OAuth 后，任务运行期间可以从详情页打开只读实时预览，把链接分享给已登录用户。完成后的录像继续按项目权限在任务详情页查看。

启用普通 AX 原生 Issue 实施时，请使用按镜像摘要固定的 AX Runner，并在 AX 出站策略中允许独立发布 Actor 访问所配置的代理。浏览器每运行一次，会在 Agent 的工位之外占用一个 AX 工位。混合部署应填写 server 与 AX 发布端都能访问的代理地址。开启任务控制的 AX 任务走独立执行路径。

## Selenium Grid

Agent 需要复现浏览器行为时，可部署 Selenium Grid。`SELENIUM_REMOTE_URL` 指向 Runner 能访问的 WebDriver 地址。接入实时预览服务时，使用 `SELENIUM_PREVIEW_URL` 配置预览地址。Runner 和浏览器查看者可能使用不同网络。

## 用演练任务核对

1. 在 Runner 中运行 `ci-agent-selenium status`，确认 Grid 就绪。
2. 用 `ci-agent-selenium start https://example.com` 打开获准的测试页面。
3. 核对任务能正常浏览，以及预期的查看者能打开已配置的实时预览。分别核对网络连通和访问权限。
4. 验证后关闭浏览器会话。截图和录制按部署的制品访问范围保存。

沿用部署的预览和录制访问控制。Runner 设置见[环境变量](./environment-variables)。
