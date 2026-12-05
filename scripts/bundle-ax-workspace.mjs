#!/usr/bin/env node
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

// esbuild already ships with tsx. Reuse its installed build tool and lockfile.
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("tsx"))("esbuild");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!process.argv[2]) throw new Error("Usage: bundle-ax-workspace.mjs <output.mjs>");
await build({ entryPoints: [path.join(root, "apps/server/src/runtime/ax/workspace/ax-workspace-command.ts")],
  outfile: process.argv[2], bundle: true, platform: "node", target: "node26", format: "esm" });
