// Vite's packed pages and chunks address their embedded resources at /assets/.
export function rewritePlannotatorAssets(source: string, artifactId: string): string {
  return source.replaceAll("/assets/", `/web/plannotator/${artifactId}/assets/`);
}

export function isPlannotatorAssetPath(path: string): boolean {
  return /^\/assets\/[A-Za-z0-9_-]+\.(?:js|css|woff2?|ttf|png|webm)$/.test(path);
}
