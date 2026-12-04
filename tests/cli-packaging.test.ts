// Guards for the ci-agent CLI packaging (K2 of !145): build:cli feeds the web
// image's public /cli/ downloads, a CI web image can never ship without them,
// and the CLI's static routes do not widen any existing proxy setting.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";


const root = process.cwd();
const read = (file: string) => readFile(path.join(root, file), "utf8");

describe("CLI packaging", () => {




  it("writes VERSION last and builds all four platforms", async () => {
    const build = await read("cli/build.sh");
    expect(build).toContain("for target in darwin_arm64 darwin_amd64 linux_amd64 linux_arm64; do");
    expect(build.indexOf('rm -f "$script_dir/dist/VERSION"')).toBeLessThan(build.indexOf("for target in"));
    expect(build.lastIndexOf('> "$script_dir/dist/VERSION"')).toBeGreaterThan(build.lastIndexOf("SHA256SUMS"));
    const installer = await read("cli/install.sh");
    expect(installer).toContain('download "$server/cli/VERSION"');
    for (const platform of ["Darwin/arm64", "Darwin/x86_64", "Linux/x86_64|Linux/amd64", "Linux/aarch64|Linux/arm64"]) {
      expect(installer).toContain(platform);
    }
    // The Session token never reaches the client's argument list.
    expect(installer).not.toMatch(/set -- "\$@" --token/);
  });

  it("serves /cli/ as static files and keeps the 15-minute API proxy timeouts", async () => {
    const nginx = await read("apps/web/nginx.conf");
    expect(nginx).toMatch(/location \/cli\/releases\/ \{\n\s+add_header Cache-Control "public, max-age=31536000, immutable";\n\s+try_files \$uri =404;\n\s+\}/);
    expect(nginx).toMatch(/location \/cli\/ \{\n\s+add_header Cache-Control "no-cache";\n\s+try_files \$uri =404;\n\s+\}/);
    const api = nginx.slice(nginx.indexOf("location /api/ {"), nginx.indexOf("location /proxy/copilot/"));
    expect(api).toContain("proxy_read_timeout 15m;");
    expect(api).toContain("proxy_send_timeout 15m;");
    expect(nginx).not.toContain("autoindex on");
  });

  it("ships no internal address in the CLI's public files", async () => {
    for (const file of ["cli/README.md", "cli/install.sh", "cli/npm/README.md", "cli/npm/prepare.mjs", "cli/npm/ci-agent.mjs"]) {
      expect(await read(file), file).not.toMatch(/\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+/);
    }
  });
});
