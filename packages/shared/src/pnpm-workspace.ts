import { load } from "js-yaml";

export function hasPnpmConfigDependencies(source: string): boolean {
  return (load(source) as { configDependencies?: unknown } | undefined)?.configDependencies !== undefined;
}
