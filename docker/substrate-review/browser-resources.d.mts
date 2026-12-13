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
