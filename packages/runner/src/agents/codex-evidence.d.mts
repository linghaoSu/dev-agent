export const CODEX_EVIDENCE_MODEL: "gpt-6.2-sol";

export function buildCodexEvidenceCommand(input: {
  executable?: string;
  workspace: string;
  config?: string[];
  gatewayOverrides?: string[];
}): string[];
