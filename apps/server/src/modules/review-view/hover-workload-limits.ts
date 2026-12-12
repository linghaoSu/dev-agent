export function integer(value: unknown, maximum: number, minimum = 1): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

export function relativePath(value: unknown): value is string {
  return typeof value === "string" && value.length < 4096 && !/[\x00-\x1f\x7f\\]/.test(value) &&
    value.split("/").every(segment => segment && segment !== "." && segment !== ".." && segment !== ".git");
}

export function lines(value: unknown): value is number[] {
  return Array.isArray(value) && value.length <= 10_000 &&
    value.every((line, index) => integer(line, 10_000_000) && (index === 0 || line > value[index - 1]));
}

export function validMaxTokensPerFile(value: unknown): value is number {
  return integer(value, 1_000_000);
}

export function validFullFileMaxLines(value: unknown): value is number {
  return integer(value, 100_000, 0);
}
