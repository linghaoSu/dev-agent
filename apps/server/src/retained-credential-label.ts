/**
 * 容器标签里的凭证身份。写入方是 retained-container.ts 的标签构造，读取方是
 * attach 复用比对与启动期 reconciliation，两侧共用同一个键，避免字面量漂移。
 */
export const RETAINED_CREDENTIAL_LABEL = "ci-agent.credential-id";

/**
 * 键不存在 / 空串 → undefined，即「legacy 部署建出的容器」。调用方必须允许这类
 * 容器继续复用：enforce 下把它判为不一致会让切换当天的全部在途 MR 容器重建。
 */
export function credentialIdFromLabels(labels: Record<string, string> | undefined): string | undefined {
  const value = labels?.[RETAINED_CREDENTIAL_LABEL];
  return typeof value === "string" && value !== "" ? value : undefined;
}
