import { describe, expect, it } from "vitest";

import {
  type CredentialAttribution,
  credentialAttributionLogLine,
  credentialAttributionNoteLine,
  credentialDeniedNote,
  credentialDeniedNoteText,
  credentialSourceLabel,
} from "../apps/server/src/credential-attribution.ts";

describe("credential attribution text", () => {
  const base: CredentialAttribution = {
    credentialId: "cred_1",
    ownerUsername: "alice",
    label: "team-key",
    source: "project",
  };

  it("names the credential label and the layer for every source", () => {
    expect(credentialAttributionLogLine(base)).toBe("使用凭证：team-key，来自 项目");
    expect(credentialAttributionLogLine({ ...base, source: "explicit" }))
      .toBe("使用凭证：team-key，来自 显式指定");
    expect(credentialAttributionLogLine({ ...base, source: "group" }))
      .toBe("使用凭证：team-key，来自 群组");
    expect(credentialAttributionLogLine({ ...base, source: "system" }))
      .toBe("使用凭证：team-key，来自 系统");
    expect(credentialSourceLabel("group")).toBe("群组");
  });

  it("never leaks the owner or the credential id", () => {
    // The owner is deliberately never rendered: an @-mention would ping the
    // owner on every task and broadcast who bound the credential to every
    // merge request participant. Logs and GitLab notes both render through
    // this function, so the exclusion belongs here, not at each site.
    for (const source of ["explicit", "project", "group", "system"] as const) {
      const line = credentialAttributionLogLine({ ...base, label: "secret-label", source });
      expect(line).toContain("secret-label");
      expect(line).not.toContain("alice");
      expect(line).not.toContain("cred_1");
    }
  });
});

describe("credentialAttributionNoteLine", () => {
  it("names the credential label and the layer for every source", () => {
    expect(credentialAttributionNoteLine({ label: "team-key", source: "explicit" }))
      .toBe("- 凭证：team-key，来自 显式指定");
    expect(credentialAttributionNoteLine({ label: "team-key", source: "project" }))
      .toBe("- 凭证：team-key，来自 项目");
    expect(credentialAttributionNoteLine({ label: "team-key", source: "group" }))
      .toBe("- 凭证：team-key，来自 群组");
    expect(credentialAttributionNoteLine({ label: "team-key", source: "system" }))
      .toBe("- 凭证：team-key，来自 系统");
  });

  it("renders nothing unless both the label and the source are present", () => {
    expect(credentialAttributionNoteLine(undefined)).toBe("");
    expect(credentialAttributionNoteLine({})).toBe("");
    expect(credentialAttributionNoteLine({ label: "team-key" })).toBe("");
    expect(credentialAttributionNoteLine({ source: "project" })).toBe("");
    expect(credentialAttributionNoteLine({ label: "", source: "project" })).toBe("");
  });

  it("keeps an unknown source verbatim instead of throwing", () => {
    const line = credentialAttributionNoteLine({ label: "team-key", source: "tenant" as never });
    expect(line).toBe("- 凭证：team-key，来自 tenant");
  });

  it("never leaks the owner or the credential id when handed a full record", () => {
    const full: CredentialAttribution = {
      credentialId: "cred_abc",
      ownerUsername: "alice",
      label: "team-key-1",
      source: "project",
    };
    const line = credentialAttributionNoteLine(full);
    expect(line).toBe("- 凭证：team-key-1，来自 项目");
    expect(line).not.toContain("alice");
    expect(line).not.toContain("cred_");
  });

  it("names only a generic reason code in the denied note", () => {
    const text = credentialDeniedNoteText();
    expect(text).toContain("no_credential_bound");
    expect(text).toBe("未找到可用凭证（no_credential_bound）。请联系管理员为该项目绑定凭证后重试。");
  });

  it("appends the previous attribution with a separator and a closing period", () => {
    const text = credentialDeniedNoteText({ label: "team-key", source: "project" });
    expect(text).toMatch(/。 上次归属：team-key，来自 .+。$/);
  });

  it("keeps an unknown source verbatim in the denied note too", () => {
    expect(credentialDeniedNoteText({ label: "team-key", source: "tenant" as never }))
      .toContain("来自 tenant");
  });

  it("leaks neither the owner, the credential id, nor any concrete reason", () => {
    const text = credentialDeniedNoteText({
      credentialId: "cred_abc",
      ownerUsername: "alice",
      label: "team-key-1",
      source: "project",
    } as CredentialAttribution);
    expect(text).toContain("team-key-1");
    expect(text).not.toContain("alice");
    expect(text).not.toContain("cred_");
    for (const reason of [
      "no_binding",
      "explicit_not_allowed",
      "access_check_unavailable",
      "owner_inactive",
      "owner_lost_access",
      "owner_not_manager",
    ]) {
      expect(text).not.toContain(reason);
    }
  });
});

describe("credentialDeniedNote", () => {
  it("names the agent and the console and nothing else", () => {
    const note = credentialDeniedNote({ agent: "codex", consoleUrl: "https://ci.example.com/settings" });

    expect(note).toContain("未找到可用凭证");
    expect(note).toContain("codex");
    expect(note).toContain("[CI Agent 控制台](https://ci.example.com/settings)");
    // 项目级绑定入口（P1-10/P1-11）尚未上线，备注不得把人指到一个不存在的页面。
    expect(note).not.toContain("项目设置页");
  });
});
