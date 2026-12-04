# 浏览器验证与实时预览

Agent 需要复现浏览器行为时，可部署 Selenium Grid。`SELENIUM_REMOTE_URL` 指向 Runner 能访问的 WebDriver 地址。接入实时预览服务时，使用 `SELENIUM_PREVIEW_URL` 配置预览地址。Runner 和浏览器查看者可能使用不同网络。

## 用演练任务核对

1. 在 Runner 中运行 `ci-agent-selenium status`，确认 Grid 就绪。
2. 用 `ci-agent-selenium start https://example.com` 打开获准的测试页面。
3. 核对任务能正常浏览，以及预期的查看者能打开已配置的实时预览。分别核对网络连通和访问权限。
4. 验证后关闭浏览器会话。截图和录制按部署的制品访问范围保存。

沿用部署的预览和录制访问控制。Runner 设置见[环境变量](./environment-variables)。
