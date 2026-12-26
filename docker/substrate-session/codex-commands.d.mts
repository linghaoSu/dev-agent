export function installSessionInstructions(home: string, instructions?: string): Promise<void>;
export function codexSessionCommands(
  modelSettings: string[],
  nativePath: string,
  terminalPath: string,
  resume?: string,
): { server: string[]; terminal: string[] };
