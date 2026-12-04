import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import type { ProxyOptions } from "vite";

// Local web-only debugging: point the dev server at a remote backend and
// replay an authenticated session cookie so the OAuth-gated API is reachable
// without running the OAuth flow against localhost.
//
// Configure via apps/web/.env (or repo-root .env), both gitignored:
//   VITE_API_PROXY_TARGET=http://127.0.0.1:8080
//   VITE_DEV_COOKIE=ci_agent_gitlab_session=<selector>
// VITE_DEV_COOKIE accepts either a bare `name=value` pair or a full
// document.cookie dump (the ci_agent_gitlab_session entry is extracted).
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const apiProxyTarget = env.VITE_API_PROXY_TARGET ?? "http://localhost:8787";
  const gitlabProxyTarget = env.VITE_GITLAB_PROXY_TARGET ?? apiProxyTarget;
  const devCookie = normalizeDevCookie(env.VITE_DEV_COOKIE);
  const targetOrigin = safeOrigin(apiProxyTarget);

  const withAuth = (target: string): ProxyOptions => ({
    target,
    changeOrigin: true,
    ws: true,
    configure(proxy) {
      proxy.on("proxyReq", (proxyReq) => {
        if (devCookie) {
          proxyReq.setHeader("cookie", devCookie);
        }
        // Same-origin gate on writes/WS checks Origin against the backend.
        if (targetOrigin) {
          proxyReq.setHeader("origin", targetOrigin);
        }
      });
      proxy.on("proxyReqWs", (proxyReq) => {
        if (devCookie) {
          proxyReq.setHeader("cookie", devCookie);
        }
        if (targetOrigin) {
          proxyReq.setHeader("origin", targetOrigin);
        }
      });
    },
  });

  return {
    plugins: [react(), tailwindcss()],
    // The commit this bundle was built from (docker/web.Dockerfile ARG BUILD_SHA); "" outside CI.
    define: {
      __CI_AGENT_BUILD_SHA__: JSON.stringify(process.env.BUILD_SHA ?? ""),
    },
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks: {
            vendor: ["react", "react-dom"],
            echarts: ["echarts"],
          },
        },
      },
    },
    server: {
      port: Number(process.env.PORT) || 5173,
      proxy: {
        "/api": withAuth(apiProxyTarget),
        "/gitlab": withAuth(gitlabProxyTarget),
      },
    },
  };
});

const SESSION_COOKIE = "ci_agent_gitlab_session";

function normalizeDevCookie(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  // A full document.cookie dump — keep only the session entry so we don't
  // replay unrelated cookies (plannotator-*, etc.) to the backend.
  if (value.includes(";") || value.startsWith(`${SESSION_COOKIE}=`) === false) {
    const match = value
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
    if (match) {
      return match;
    }
  }
  // Bare selector value, or already a single `name=value` pair.
  return value.includes("=") ? value : `${SESSION_COOKIE}=${value}`;
}

function safeOrigin(target: string): string | undefined {
  try {
    return new URL(target).origin;
  } catch {
    return undefined;
  }
}
