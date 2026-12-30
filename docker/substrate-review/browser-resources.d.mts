export const deniedApiFile: string;
export const maxApiOrigins: number;
export function isTestApiOrigin(value: unknown): value is string;
export interface BrowserResource {
  name: string;
  createdAt: string;
  cleanedAt?: string;
}
export const browserResourceFile: string;
export const browserResourceLimit: number;
export const browserResourceBytes: number;
export function isBrowserResourceName(name: unknown): name is string;
export function parseBrowserResources(value: unknown): BrowserResource[] | undefined;
