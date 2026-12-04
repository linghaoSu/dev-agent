export interface ControlledEnvironmentScope { bindingHash: string; home: string }
export interface CodexControlledEnvironment { readonly version: 1; readonly bindingHash: string; readonly env: Readonly<Record<string, string>> }
export function createCodexControlledEnvironment(source: Record<string, string>, scope: ControlledEnvironmentScope): CodexControlledEnvironment;
export function validateCodexControlledEnvironment(capsule: unknown, scope: ControlledEnvironmentScope): Readonly<Record<string, string>>;
export function codexControlledTaskChildEnvironment(capsule: unknown, scope: ControlledEnvironmentScope, brokerEnvironment?: Record<string, string | undefined>): Readonly<Record<string, string>>;
export function codexControlledTransportEnvironment(capsule: unknown, scope: ControlledEnvironmentScope): Readonly<Record<string, string>> | undefined;
export function validateCodexControlledTransportEnvironment(transport: unknown, capsule: unknown, scope: ControlledEnvironmentScope): void;
export function codexControlledEnvironmentFile(capsule: CodexControlledEnvironment): { path: "bridge/task-env.json"; content: string; sha256: string };
