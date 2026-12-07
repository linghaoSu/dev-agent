/** Below this length a withheld secret is compared as a whole field, not searched for (see assertLaunchWithholdsSecrets). */
const WITHHELD_SUBSTRING_MIN_LENGTH = 12;

/**
 * Refuses a launch whose sandbox inputs carry a withheld secret (phase2 2.8 N2: an upstream key or the deployment's
 * static proxy token never enters an AX sandbox). The message never names or quotes the secret.
 *
 * A secret of WITHHELD_SUBSTRING_MIN_LENGTH characters or more is searched for anywhere in the env values, config
 * overrides, arguments and private files. A shorter one (a gateway may accept a key like `test`) would match unrelated
 * text such as a model name `test-model`, so it is compared exactly instead: an env value, an argument, or a config
 * override's value (after its first `=`) that IS the secret.
 */
export function assertLaunchWithholdsSecrets(
  launch: { env?: Record<string, string>; codexConfigOverrides?: readonly string[]; extraArgs?: readonly string[]; privateFiles?: ReadonlyArray<{ content: Buffer | string }> },
  withheld: readonly string[],
): void {
  const secrets = withheld.map((secret) => secret.trim()).filter((secret) => secret.length > 0);
  if (!secrets.length) return;
  const texts = [
    ...Object.values(launch.env ?? {}),
    ...launch.codexConfigOverrides ?? [],
    ...launch.extraArgs ?? [],
    ...(launch.privateFiles ?? []).map((file) => typeof file.content === "string" ? file.content : file.content.toString("utf8")),
  ];
  const long = secrets.filter((secret) => secret.length >= WITHHELD_SUBSTRING_MIN_LENGTH);
  const short = new Set(secrets.filter((secret) => secret.length < WITHHELD_SUBSTRING_MIN_LENGTH));
  const fields = [
    ...Object.values(launch.env ?? {}),
    ...(launch.codexConfigOverrides ?? []).map((line) => line.slice(line.indexOf("=") + 1)),
    ...launch.extraArgs ?? [],
  ].map((field) => field.trim());
  if (texts.some((text) => long.some((secret) => text.includes(secret))) || fields.some((field) => short.has(field))) {
    throw new Error("AX provider agent launch would hand an upstream secret to the sandbox");
  }
}
