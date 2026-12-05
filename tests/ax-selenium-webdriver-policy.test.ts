import { expect, it } from "vitest";
import { seleniumWebDriverCommand } from "../apps/server/src/ax-selenium-webdriver-policy.ts";

const id = "a".repeat(32);
const root = `/session/${id}`;
const chromeElement = `f.${"A".repeat(32)}.d.${"b".repeat(32)}.e.42`;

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

it("accepts ChromeDriver's modern element ID as one path segment", () => {
  const path = `${root}/element/${chromeElement}`;
  expect(seleniumWebDriverCommand("GET", path + "/text")).toEqual({ sessionId: id, screenshot: false });
  expect(seleniumWebDriverCommand("GET", root + "/element/f.z9.d.Ag.e.1/text"))
    .toEqual({ sessionId: id, screenshot: false });
  expect(seleniumWebDriverCommand("GET", path + "/screenshot")).toEqual({ sessionId: id, screenshot: true });
  for (const action of ["clear", "value", "click"]) {
    expect(seleniumWebDriverCommand("POST", path + "/" + action)).toEqual({ sessionId: id, screenshot: false });
  }
});

it("requires the exact WebDriver method and denies unknown protocol routes", () => {
  for (const [method, suffix] of [
    ["GET", "/window/new"], ["POST", "/goog/cdp/execute"],
    ["POST", "/chromium/send_command_and_get_result"], ["GET", "/se/cdp"],
    ["POST", "/window/new?unused=1"], ["GET", "/element/../screenshot"],
    ["GET", "/element/%2e%2e/text"], ["GET", `/element/${chromeElement}/../text`],
    ["GET", `/element/${chromeElement}%2Fother/text`], ["GET", "/element/f.short..d.short.e.42/text"],
    ["POST", `/element/${chromeElement}/execute`],
  ]) {
    expect(seleniumWebDriverCommand(method!, root + suffix)).toBeUndefined();
  }
});
