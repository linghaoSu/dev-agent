/**
 * Key/value row with a dotted leader, matching the design's `.cfg-row`.
 *
 * `tone`:
 * - `"masked"` — a real but redacted secret, rendered letter-spaced like the
 *   design's `.cv.masked`.
 * - `"placeholder"` — no value is available to the browser at all; dimmed
 *   without the letter-spacing, which would only mangle CJK copy.
 */
export function ConfigRow({
  label,
  title,
  tone,
  value,
}: {
  label: string;
  title?: string;
  tone?: "masked" | "placeholder";
  value: string;
}) {
  return (
    <div className="config-row" title={title}>
      <span className="config-key">{label}</span>
      <span aria-hidden="true" className="config-leader" />
      <code className={tone ? `config-value ${tone}` : "config-value"}>{value}</code>
    </div>
  );
}
