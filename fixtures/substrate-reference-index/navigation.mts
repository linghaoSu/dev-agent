// The desktop jump test and both index guests use the same files and token.
export const navigationFiles = ([["origin", "a.ts"], ["middle", "aa.ts"], ["destination", "b.ts"]] as const)
  .map(([fileId, newPath]) => ({
    fileId, newPath,
    lines: Array.from({ length: fileId === "origin" ? 96 : 160 }, (_, row) =>
      fileId === "origin" && row === 0 ? "target();" : fileId === "origin" && row === 1 ? 'import "./b";' :
        fileId === "destination" && row === 95 ? "function target() {}" : "const item" + row + " = " + row + ";"),
  }));

export const targetToken = { line: 1, col: 1, len: 6, hover: "function target(): void", def: { path: "b.ts", line: 96 } };
