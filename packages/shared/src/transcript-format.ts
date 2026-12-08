export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizedType(value: unknown): string | undefined {
  return typeof value === "string" ? value.replace(/\./g, "_").replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase() : undefined;
}

/**
 * Lifts the shell command out of a bash-style tool call's input, so the
 * renderer can show it as a command block. The remaining keys (description,
 * timeout, …) stay in the JSON preview; an input reduced to nothing yields
 * `undefined` rather than an empty object.
 */
export function splitCommandInput(tool: string, input: unknown): { command?: string; rest: unknown } {
  if (tool.toLowerCase() !== "bash" || !isRecord(input)) {
    return { rest: input };
  }
  const command = stringValue(input.command);
  if (!command) {
    return { rest: input };
  }
  const { command: _command, ...rest } = input;
  return { command, rest };
}

export function compactJsonPreview(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value || undefined;
  }
  if (Array.isArray(value) && value.length === 0) {
    return undefined;
  }
  if (isRecord(value) && Object.keys(value).length === 0) {
    return undefined;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return undefined;
  }
}
