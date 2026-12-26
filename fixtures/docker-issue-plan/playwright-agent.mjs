#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, lstat, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, request } from "node:http";
import { promisify } from "node:util";

const externalOwner = process.env.CI_AGENT_PLAYWRIGHT_SOCKET?.startsWith("/tmp/ax-browser-");
const fixtureUrl = externalOwner ? "http://localhost/fixture" : "http://issue-browser.invalid/fixture";
const egressSocket = "/run/ci-agent-playwright-egress.sock";

async function requireEgressDenial() {
  const status = await new Promise((resolve, reject) => {
    const denied = request({ socketPath: egressSocket, path: "http://not-listed.invalid/", timeout: 5_000 }, reply => {
      reply.resume();
      resolve(reply.statusCode);
    });
    denied.on("timeout", () => denied.destroy(new Error("Browser egress denial did not respond")));
    denied.on("error", reject);
    denied.end();
  });
  assert.equal(status, 403);
}

async function requireOAuthConnectDenial(authority) {
  const proxy = new URL(process.env.HTTPS_PROXY);
  assert.equal(proxy.hostname, "127.0.0.1");
  const status = await new Promise((resolve, reject) => {
    const denied = request(proxy, { method: "CONNECT", path: authority, timeout: 5_000 });
    denied.once("connect", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    denied.once("timeout", () => denied.destroy(new Error("OAuth CONNECT denial did not respond")));
    denied.once("error", reject);
    denied.end();
  });
  assert.equal(status, 403);
}


let prompt;
if (process.env.CI_AGENT_PLAYWRIGHT_TASK) {
  let requests = 0;
  const proxy = createServer((request, response) => {
    if (request.url !== fixtureUrl || request.headers.authorization || request.headers.cookie) {
      response.writeHead(403).end();
      return;
    }
    requests += 1;
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
      '<input id="field" oninput="document.querySelector(&quot;#value&quot;).textContent=this.value"><output id="value"></output>',
    );
  });
  let browserStep = "proxy";
  try {
    const gateway = process.argv.find(arg => /^openai_base_url=http:\/\/127\.0\.0\.1:[0-9]+\/v1$/.test(arg));
    const copilotKey = "model_providers.ci_agent_copilot.base_url=";
    const copilotSetting = process.argv.find(arg => arg.startsWith(copilotKey));
    const base = gateway?.slice("openai_base_url=".length) ?? copilotSetting?.slice(copilotKey.length);
    const loopback = base && /^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(base);
    const oauthConnect = process.env.CODEX_CA_CERTIFICATE === "/run/ci-agent-codex-fixture-ca.pem";
    const review = process.env.GITLAB_PROJECT_BRANCH === "feature";
    if (oauthConnect) assert((await lstat("/run/ci-agent-codex-oauth.sock")).isSocket());
    if (loopback || oauthConnect) {
      browserStep = "approved-plan";
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      prompt = Buffer.concat(chunks).toString("utf8");
    }
    if (review) {
      browserStep = "review-isolation";
      assert(loopback && prompt.includes("ci-agent-playwright"));
      assert(!prompt.includes("ci-agent-selenium"));
      for (const name of ["GITLAB_FE_PR_TOKEN", "GITLAB_TOKEN", "CI_AGENT_GLAB_TOKEN"]) {
        assert(!process.env[name], `Unexpected ${name} in the review container`);
      }
    } else if (loopback || oauthConnect) {
      const approvedPlanPath = "/run/ci-agent-approved-issue-plan.md";
      assert(prompt.includes(`Source: ${approvedPlanPath}`));
      const expectedHash = /^- Plan hash: ([a-f0-9]{64})$/m.exec(prompt)?.[1];
      assert(expectedHash);
      const approvedPlan = await readFile(approvedPlanPath, "utf8");
      assert(approvedPlan.startsWith("# Issue #7 Implementation Plan"));
      assert.equal(createHash("sha256").update(approvedPlan).digest("hex"), expectedHash);
      console.error("Task browser fixture read the exact approved Issue plan");
    }
    assert(!Object.keys(process.env).some(name => name.startsWith("SELENIUM_") && process.env[name]));
    if (loopback) {
      browserStep = "codex-gateway";
      const denied = await fetch(base + "/responses", { method: "POST", headers: { authorization: "Bearer synthetic-wrong-token" } });
      assert.equal(denied.status, 401);
      const key = copilotSetting ? "OPENAI_API_KEY" : "CODEX_API_KEY";
      const auth = { authorization: `Bearer ${process.env[key]}` };
      const other = await fetch(base + "/models", { headers: auth });
      assert.equal(other.status, 404);
      const anotherCredential = await fetch(new URL("/proxy/openai/another-fixture-credential/v1/responses", base), {
        method: "POST", headers: auth,
      });
      assert.equal(anotherCredential.status, 404);
    }
    if (oauthConnect) {
      browserStep = "native-oauth";
      await requireOAuthConnectDenial("not-listed.invalid:443");
      await requireOAuthConnectDenial("auth.openai.invalid:443");
      const output = execFileSync("/usr/local/bin/codex", ["-c", "check_for_update_on_startup=false",
        "exec", "--skip-git-repo-check", "--json", "--model", "gpt-5.4", "Confirm the synthetic native Codex route."], {
        input: "", encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"],
      });
      assert(output.includes("The synthetic native Codex route is ready."));
      console.error("Stock Codex used its native OAuth route and unrelated CONNECT origins were refused");
    }
    if (gateway || copilotSetting) {
      browserStep = "stock-codex";
      const modelSettings = copilotSetting ? process.argv.flatMap((argument, index) =>
        process.argv[index - 1] === "-c" && (argument === "model_provider=ci_agent_copilot" ||
          argument.startsWith("model=") || argument.startsWith("model_providers.ci_agent_copilot.")) ? ["-c", argument] : [])
        : ["-c", "model_provider=openai", "-c", gateway];
      // The real CLI reads piped stdin, even with a prompt argument.
      const output = execFileSync("/usr/local/bin/codex", [
        ...modelSettings, "-c", "check_for_update_on_startup=false",
        "exec", "--skip-git-repo-check", "--json", ...(!copilotSetting ? ["--model", "gpt-5"] : []),
        "Confirm the synthetic Codex gateway connection.",
      ], { input: "", encoding: "utf8", timeout: 30_000, stdio: ["pipe", "pipe", "pipe"] });
      assert(output.includes("The synthetic Codex gateway connection is ready."));
      assert(loopback, "The stock model request must enter the task-owned loopback relay");
    }
    const relayMounted = await lstat(egressSocket).then(stat => stat.isSocket(), () => false);
    const isolated = process.env.CI_AGENT_PLAYWRIGHT_ISOLATED === "1";
    const cli = (args) => promisify(execFile)("ci-agent-playwright", args, { timeout: 30_000 });
    if (isolated) {
      assert.equal(relayMounted, false);
      await assert.rejects(access("/run/ci-agent-playwright-preview"), { code: "ENOENT" });
      await assert.rejects(cli(["open", "http://not-listed.invalid/"]));
    } else if (relayMounted) {
      await requireEgressDenial();
    } else if (!externalOwner) {
      await once(proxy.listen(17891, "127.0.0.1"), "listening");
    }
    browserStep = "open";
    const opened = JSON.parse((await cli(["open", fixtureUrl])).stdout);
    assert.equal(opened.status, 200);
    assert(opened.screenshotPath);
    if (review) {
      browserStep = "review-commit";
      const git = ref => execFileSync("git", ["-c", `safe.directory=${process.cwd()}`, "rev-parse", ref], { encoding: "utf8" }).trim();
      assert.equal((await cli(["text", "#head"])).stdout.trim(), git("HEAD"));
      assert.equal((await cli(["text", "#base"])).stdout.trim(), git("refs/remotes/origin/main"));
      assert.equal((await cli(["text", "#seed"])).stdout.trim(), (await readFile("seed.txt", "utf8")).trim());
      // The retained MR must still contain the original contents when the browser exits.
      await writeFile("seed.txt", "only in the disposable review checkout\n");
    }
    browserStep = "fill";
    await cli(["fill", "#field", "from the same task"]);
    browserStep = "read";
    assert.equal((await cli(["text", "#value"])).stdout.trim(), "from the same task");
    assert(isolated || externalOwner || relayMounted || requests > 0);
    console.error("Task browser fixture confirmed the page operation before preview");
    const artifactRoot = process.env.BROWSER_TASK_ARTIFACT_DIR;
    const marker = ".fixture-preview-observed";
    const external = isolated || externalOwner;
    const observed = external ? marker : artifactRoot?.startsWith("/workspace/.ci-agent-runtime/")
      ? join(artifactRoot, marker) : undefined;
    if (observed) {
      browserStep = "preview";
      const deadline = AbortSignal.timeout(20_000);
      while (!await access(observed).then(() => true, () => false)) await delay(100, undefined, { signal: deadline });
      if (external || artifactRoot?.startsWith("/workspace/.ci-agent-runtime/")) {
        if (external) await rm(observed);
        await cli(["end"]);
        const reopened = JSON.parse((await cli(["open", fixtureUrl])).stdout);
        assert.equal(reopened.status, 200);
        assert(reopened.screenshotPath && reopened.screenshotPath !== opened.screenshotPath);
        await cli(["fill", "#field", "second browser session"]);
        assert.equal((await cli(["text", "#value"])).stdout.trim(), "second browser session");
      }
    }
    // The foreground task owner closes the browser when the agent exits.
    console.error("Task browser fixture used the scoped proxy and preserved state across commands");
  } catch (error) {
    const networkError = /net::(ERR_[A-Z_]+)/.exec(error?.stderr ?? "")?.[1];
    const httpStatus = Number.isInteger(error?.actual) ? error.actual : undefined;
    console.error(`Task browser fixture failed step=${browserStep}`
      + (networkError ? ` network=${networkError}` : "")
      + (httpStatus ? ` status=${httpStatus}` : ""));
    throw error;
  } finally {
    if (proxy.listening) {
      proxy.closeAllConnections();
      await new Promise(resolve => proxy.close(resolve));
    }
  }
}

const child = spawn("/opt/fixture/fake-codex", process.argv.slice(2), {
  stdio: prompt === undefined ? "inherit" : ["pipe", "inherit", "inherit"],
});
if (prompt !== undefined) child.stdin.end(prompt);
const [code] = await once(child, "exit");
process.exitCode = code ?? 1;
