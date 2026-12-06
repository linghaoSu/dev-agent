import { expect, it } from "vitest";
import { seleniumWebDriverCommand } from "../apps/server/src/runtime/ax/selenium-webdriver-policy.ts";

const id = "a".repeat(32);
const root = `/session/${id}`;

it("admits the published Selenium CLI method and path pairs", () => {
  for (const [method, suffix] of [
    ["GET", "/url"], ["GET", "/title"], ["GET", "/source"], ["GET", "/window"],
    ["GET", "/element/e-1/text"], ["POST", "/url"], ["POST", "/element"],
    ["POST", "/execute/sync"], ["POST", "/actions"], ["POST", "/se/log"], ["POST", "/log"],
    ["POST", "/window"], ["POST", "/window/new"], ["POST", "/window/rect"], ["POST", "/cookie"],
    ["POST", "/element/e-1/clear"], ["POST", "/element/e-1/value"], ["POST", "/element/e-1/click"],
    ["DELETE", ""], ["DELETE", "/cookie"],
  ]) {
    expect(seleniumWebDriverCommand(method!, root + suffix)).toEqual({ sessionId: id, screenshot: false });
  }
  for (const suffix of ["/screenshot", "/element/e-1/screenshot"]) {
    expect(seleniumWebDriverCommand("GET", root + suffix)).toEqual({ sessionId: id, screenshot: true });
  }
});

it("requires the exact WebDriver method and denies unknown protocol routes", () => {
  for (const [method, suffix] of [
    ["GET", "/window/new"], ["POST", "/goog/cdp/execute"],
    ["POST", "/chromium/send_command_and_get_result"], ["GET", "/se/cdp"],
    ["POST", "/window/new?unused=1"], ["GET", "/element/../screenshot"],
  ]) {
    expect(seleniumWebDriverCommand(method!, root + suffix)).toBeUndefined();
  }
});
