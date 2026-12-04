// consolidation-plan-2026-11 阶段二 2.8 N1: the server's model-upstream egress proxy. Pins that an unset deployment gets the
// global fetch itself (zero change), that a set one goes through a SOCKS5 dispatcher, that a bad value or auth file fails
// startup instead of going direct without echoing secrets, and that the production assembly hands the same fetch to the
// Copilot manager and the /proxy/copilot route, with the password in the operator log redaction.
import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Fastify from "fastify";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

const registerProviderProxy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../apps/server/src/http/provider-proxy.ts", () => ({ registerProviderProxy }));

const { loadConfig } = await import("../apps/server/src/config.ts");
const { createModelUpstream, parseEgressProxyAuth } = await import("../apps/server/src/outbound-http.ts");
const { createProviderAssembly } = await import("../apps/server/src/http/provider-assembly.ts");
const { InMemoryStore } = await import("../apps/server/src/store.ts");

const PASSWORD = "s3cret-proxy-pass";

afterEach(() => {
  vi.unstubAllGlobals();
  registerProviderProxy.mockClear();
});

describe("SERVER_EGRESS_PROXY / SERVER_EGRESS_PROXY_AUTH_FILE in loadConfig (2.8 N1)", () => {
  it("adds nothing to the config when unset (an unset deployment's config is unchanged)", () => {
    expect(loadConfig({})).not.toHaveProperty("serverEgressProxy");
    expect(loadConfig({ SERVER_EGRESS_PROXY: "  " })).not.toHaveProperty("serverEgressProxy");
  });

  it("takes socks5://host:port, and an absolute auth file path", () => {
    expect(loadConfig({ SERVER_EGRESS_PROXY: " socks5://proxy.internal:1080/ " }).serverEgressProxy).toEqual({ url: "socks5://proxy.internal:1080" });
    expect(loadConfig({ SERVER_EGRESS_PROXY: "socks5://10.0.0.5:7890", SERVER_EGRESS_PROXY_AUTH_FILE: "/run/secrets/ax/egress-proxy" }).serverEgressProxy)
      .toEqual({ url: "socks5://10.0.0.5:7890", authFile: "/run/secrets/ax/egress-proxy" });
  });

  it.each([
    ["not a URL", "proxy.internal:1080"],
    ["an HTTP proxy", "http://proxy.internal:3128"],
    ["no port", "socks5://proxy.internal"],
    ["credentials in the URL", `socks5://user:${PASSWORD}@proxy.internal:1080`],
    ["a path", "socks5://proxy.internal:1080/x"],
    ["a query", "socks5://proxy.internal:1080?a=1"],
  ])("refuses to start with %s, without echoing the value", (_label, value) => {
    let message = "";
    try {
      loadConfig({ SERVER_EGRESS_PROXY: value });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^SERVER_EGRESS_PROXY must be a socks5:\/\/host:port URL/);
    expect(message).not.toContain(value);
    expect(message).not.toContain(PASSWORD);
  });

  it("refuses an auth file without the proxy, and a relative auth file path", () => {
    expect(() => loadConfig({ SERVER_EGRESS_PROXY_AUTH_FILE: "/run/secrets/ax/egress-proxy" })).toThrow("SERVER_EGRESS_PROXY_AUTH_FILE requires SERVER_EGRESS_PROXY");
    expect(() => loadConfig({ SERVER_EGRESS_PROXY: "socks5://p:1080", SERVER_EGRESS_PROXY_AUTH_FILE: "secrets/proxy" }))
      .toThrow("SERVER_EGRESS_PROXY_AUTH_FILE must be an absolute server-readable private file path");
  });
});

describe("createModelUpstream (2.8 N1)", () => {
  it("is the global fetch itself, with nothing to redact, when no proxy is configured", async () => {
    const upstream = await createModelUpstream({});
    expect(upstream.fetch).toBe(fetch);
    expect(upstream.redactionSecrets).toEqual([]);
  });

  it("sends every request through one SOCKS5 dispatcher when a proxy is configured", async () => {
    const global = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", global);
    const upstream = await createModelUpstream({ serverEgressProxy: { url: "socks5://proxy.internal:1080" } });
    expect(upstream.fetch).not.toBe(global);
    await upstream.fetch("https://api.github.com/copilot_internal/v2/token", { headers: { a: "b" } });
    await upstream.fetch("https://api.githubcopilot.com/models");
    const [first, second] = global.mock.calls as unknown as Array<[string, RequestInit & { dispatcher: unknown }]>;
    expect(first![0]).toBe("https://api.github.com/copilot_internal/v2/token");
    expect(first![1]).toMatchObject({ headers: { a: "b" } });
    // undici is apps/server's dependency only (no import from tests/): the dispatcher is checked by its class name.
    expect((first![1].dispatcher as { constructor: { name: string } }).constructor.name).toBe("Socks5ProxyAgent");
    expect(second![1].dispatcher).toBe(first![1].dispatcher);
    expect(upstream.redactionSecrets).toEqual([]);
  });

  it("reads `username:password` from the auth file and gives the password to redact", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "egress-proxy-"));
    const file = path.join(dir, "auth");
    await writeFile(file, `proxy-user:${PASSWORD}\n`, { mode: 0o600 });
    const upstream = await createModelUpstream({ serverEgressProxy: { url: "socks5://proxy.internal:1080", authFile: file } });
    expect(upstream.redactionSecrets).toEqual([PASSWORD]);
    // A symlink is not followed: the file must be the private file itself.
    const link = path.join(dir, "link");
    await symlink(file, link);
    await expect(createModelUpstream({ serverEgressProxy: { url: "socks5://p:1080", authFile: link } }))
      .rejects.toThrow("SERVER_EGRESS_PROXY_AUTH_FILE cannot be safely opened");
  });

  it("fails startup on a missing or malformed auth file, never echoing its contents", async () => {
    const proxy = (content: string | undefined) => createModelUpstream(
      { serverEgressProxy: { url: "socks5://proxy.internal:1080", authFile: "/run/secrets/ax/egress-proxy" } },
      { readFile: async () => content },
    );
    await expect(proxy(undefined)).rejects.toThrow("SERVER_EGRESS_PROXY_AUTH_FILE does not exist");
    for (const content of ["", PASSWORD, `:${PASSWORD}`, "user:", `user:${PASSWORD}\nextra`, `user:${"x".repeat(256)}`]) {
      const error = await proxy(content).then(() => undefined, (caught: Error) => caught);
      expect(error?.message, JSON.stringify(content)).toBe("SERVER_EGRESS_PROXY_AUTH_FILE must hold one line `username:password` (each at most 255 bytes)");
    }
    expect(parseEgressProxyAuth(`u:${PASSWORD}:with-colon\r\n`)).toEqual({ username: "u", password: `${PASSWORD}:with-colon` });
  });
});

describe("the production assembly hands the model-upstream fetch over (2.8 N1)", () => {
  async function assemble(modelUpstream?: Awaited<ReturnType<typeof createModelUpstream>>) {
    const root = await mkdtemp(path.join(tmpdir(), "egress-assembly-"));
    const config = loadConfig({ WORKSPACE_ROOT: root, PROVIDER_AUTH_DIR: path.join(root, "provider-auth") });
    const fastify = Fastify();
    const result = await createProviderAssembly({
      fastify, config, store: new InMemoryStore(), credentialDelivery: { resolve: async () => undefined } as never,
      injectedCopilotAuth: undefined, ...(modelUpstream ? { modelUpstream } : {}),
    });
    await fastify.close();
    return result;
  }

  it("gives the Copilot manager and /proxy/copilot the same proxied fetch, and redacts the proxy password", async () => {
    const proxied = vi.fn(fetch);
    const { copilotAuth, operatorLogRedactor } = await assemble({ fetch: proxied, redactionSecrets: [PASSWORD] });
    expect((copilotAuth as unknown as { fetcher: unknown }).fetcher).toBe(proxied);
    expect(registerProviderProxy).toHaveBeenCalledTimes(1);
    expect((registerProviderProxy.mock.calls[0] as unknown[])[1]).toMatchObject({ fetcher: proxied });
    expect(operatorLogRedactor.redact(`socks auth ${PASSWORD} failed`)).not.toContain(PASSWORD);
  });

  it("changes nothing without a proxy: the global fetch, and no fetcher handed to the route (its own `?? fetch`)", async () => {
    const { copilotAuth } = await assemble(await createModelUpstream(loadConfig({})));
    expect((copilotAuth as unknown as { fetcher: unknown }).fetcher).toBe(fetch);
    expect((registerProviderProxy.mock.calls[0] as unknown[])[1]).toMatchObject({ fetcher: fetch });
    registerProviderProxy.mockClear();
    // app.ts tests and other callers that pass nothing keep the route's own default.
    const bare = await assemble();
    expect((bare.copilotAuth as unknown as { fetcher: unknown }).fetcher).toBe(fetch);
    expect((registerProviderProxy.mock.calls[0] as unknown[])[1]).not.toHaveProperty("fetcher");
  });

  it("is built once in index.ts from the config and handed to the Copilot manager and createServerApp; app.ts passes it on", async () => {
    const parse = async (file: string) => {
      const text = await readFile(new URL(`../apps/server/src/${file}`, import.meta.url), "utf8");
      return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    };
    const calls = (file: ts.SourceFile, match: (node: ts.CallExpression | ts.NewExpression) => boolean) => {
      const found: Array<ts.CallExpression | ts.NewExpression> = [];
      const visit = (node: ts.Node): void => {
        if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && match(node)) found.push(node);
        ts.forEachChild(node, visit);
      };
      visit(file);
      return found;
    };
    const index = await parse("index.ts");
    const built = calls(index, (node) => node.expression.getText(index) === "createModelUpstream");
    expect(built.map((node) => node.getText(index))).toEqual(["createModelUpstream(config)"]);
    const declaration = built[0]!.parent.parent;
    expect(ts.isVariableDeclaration(declaration) && declaration.name.getText(index)).toBe("modelUpstream");
    const managers = calls(index, (node) => ts.isNewExpression(node) && node.expression.getText(index) === "CopilotAuthManager");
    expect(managers).toHaveLength(1);
    expect(managers[0]!.arguments![0]!.getText(index)).toContain("fetcher: modelUpstream.fetch");
    const [app] = calls(index, (node) => node.expression.getText(index) === "createServerApp");
    const appArg = app!.arguments![0]!;
    expect(ts.isObjectLiteralExpression(appArg) && appArg.properties.some((p) => p.getText(index) === "modelUpstream")).toBe(true);

    const appFile = await parse("app.ts");
    const [assembly] = calls(appFile, (node) => node.expression.getText(appFile) === "createProviderAssembly");
    expect(assembly!.arguments![0]!.getText(appFile)).toMatch(/\bmodelUpstream\b/);
  });
});
