const categoryLabels = new Map<string, string>([
  ["issue", "问题"],
  ["suggestion", "建议"],
  ["question", "疑问"],
  ["nitpick", "细节"],
]);

const categoryAliases = new Map<string, string>([
  ["bug", "issue"],
  ["nit", "nitpick"],
]);

const severityLabels = new Map<string, string>([
  ["critical", "严重"],
  ["high", "高"],
  ["medium", "中"],
  ["low", "低"],
  ["warning", "警告"],
]);

export function normalizeReviewTaxonomy(
  category: string | undefined,
  severity: string | undefined,
): { category?: string; severity?: string } {
  const normalizedCategory = normalizeCategory(category);
  const severityToken = normalizedToken(severity);
  const severityCategory = severityToken ? categoryAliases.get(severityToken) : undefined;
  return {
    category: normalizedCategory ?? severityCategory,
    severity: severityCategory ? undefined : severity,
  };
}

export function localizedCategory(category: string | undefined): string | undefined {
  if (!category) {
    return undefined;
  }
  const normalized = normalizeCategory(category) ?? category;
  return categoryLabels.get(normalized.trim().toLowerCase()) ?? normalized;
}

export function localizedSeverity(severity: string | undefined): string | undefined {
  if (!severity) {
    return undefined;
  }
  return severityLabels.get(severity.trim().toLowerCase()) ?? severity;
}

function normalizeCategory(category: string | undefined): string | undefined {
  const token = normalizedToken(category);
  if (!token) {
    return undefined;
  }
  return categoryAliases.get(token) ?? category;
}

function normalizedToken(value: string | undefined): string | undefined {
  const token = value?.trim().toLowerCase();
  return token || undefined;
}

/**
 * The canonical severity key ("critical", "high"…) for a free-form severity,
 * or undefined when it is not one of `severityLabels`. Accepts the key in any
 * case and the Chinese label, since both reach the reporter today.
 */
export function canonicalSeverity(severity: string | undefined): string | undefined {
  const token = normalizedToken(severity);
  if (!token) {
    return undefined;
  }
  if (severityLabels.has(token)) {
    return token;
  }
  for (const [key, label] of severityLabels) {
    if (label === severity!.trim()) {
      return key;
    }
  }
  return undefined;
}

/** The canonical category ("issue", "nitpick"…) after aliases, lower-cased. */
export function canonicalCategory(category: string | undefined, severity: string | undefined): string | undefined {
  return normalizeReviewTaxonomy(category, severity).category?.trim().toLowerCase();
}
