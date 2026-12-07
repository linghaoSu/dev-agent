export function runAxCodexSession(input: {
  executable: string;
  overrides?: readonly string[];
  terminalCommand?: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  descriptorPath: string;
}): Promise<number>;
