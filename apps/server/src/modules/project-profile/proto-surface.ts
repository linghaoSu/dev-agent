/**
 * Project profile phase 3 (design §2.6.3–§2.6.5): the proto API surface of a
 * backend's API root, its base → head changes, and the names its generated
 * clients give each element. A tolerant proto2/proto3 reader, not a
 * compiler: it reads what the surface needs (services, rpcs and their HTTP
 * rules, messages, fields with json names and validate rules, enums) and
 * skips the rest. Pure; the caller reads the `.proto` files.
 */
import type { ExportChangeEffect, ExportChangeKind } from "@ci-agent/shared";

export interface ProtoField {
  name: string;
  number: number;
  type: string;
  label: "repeated" | "optional" | "required" | "";
  /** The JSON (and generated TS) name: `json_name` or lowerCamel of `name`. */
  jsonName: string;
  /** The `(validate.rules)` option text, normalized; empty when none. */
  rules: string;
  oneof?: string;
}

export interface ProtoMessage {
  /** Fully qualified within the package: `ListUsersRequest`, `Outer.Inner`. */
  name: string;
  fields: ProtoField[];
  file: string;
  line: number;
}

export interface ProtoEnum {
  name: string;
  values: Array<{ name: string; number: number }>;
  file: string;
  line: number;
}

export interface ProtoRpc {
  service: string;
  name: string;
  request: string;
  response: string;
  /** `stream` on either side: a streaming call is another calling convention. */
  requestStream?: boolean;
  responseStream?: boolean;
  /** `GET /apis/x/v1/users/{id}`; empty without a `google.api.http` rule. */
  http: string;
  /** The rule's `body`. */
  body: string;
  file: string;
  line: number;
}

export interface ProtoSurface {
  /** `package` → elements; elements are keyed `<package>.<name>`. */
  messages: Map<string, ProtoMessage>;
  enums: Map<string, ProtoEnum>;
  rpcs: Map<string, ProtoRpc>;
}

export function emptyProtoSurface(): ProtoSurface {
  return { messages: new Map(), enums: new Map(), rpcs: new Map() };
}

/** `page_size` → `pageSize` (protoc's json name). */
export function protoJsonName(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

/**
 * Comments become spaces (line count kept); string literals are skipped
 * first, so `"https://…"` in an option is not read as a comment.
 */
function stripComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (char === '"' || char === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== char && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const block = text.slice(i, end < 0 ? text.length : end + 2);
      out += block.replace(/[^\n]/g, " ");
      i += block.length;
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

/**
 * Splits at top-level `sep`: not inside `{}`, `[]`, `()` or a string literal, so a `,` or `}` in a
 * quoted value (`prefix: "a,b"`, `suffix: "}"`) neither splits nor closes anything.
 */
export function splitTopLevel(text: string, sep = ","): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (quote) {
      if (char === "\\") i += 1;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === "{" || char === "[" || char === "(") depth += 1;
    else if (char === "}" || char === "]" || char === ")") depth -= 1;
    else if (char === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** String literal contents blanked (same length, quotes kept): block and statement scanning ignore them. */
function maskStrings(text: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (quote) {
      if (char === "\\" && i + 1 < text.length) {
        out += "  ";
        i += 1;
        continue;
      }
      if (char === quote) quote = "";
      out += char === quote || !quote ? char : char === "\n" ? "\n" : " ";
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    out += char;
  }
  return out;
}

/** Normalizes option text: no whitespace differences. */
function squash(text: string): string {
  return text.replace(/\s+/g, " ").replace(/\s*([{}:;,\[\]()=])\s*/g, "$1").trim();
}

/** Reads one `.proto` file into `surface` (repo-relative `file` for locations). */
export function parseProtoFile(text: string, file: string, surface: ProtoSurface = emptyProtoSurface()): ProtoSurface {
  const src = stripComments(text);
  // Same offsets as `src`, strings blanked: braces and brackets are counted on this one.
  const code = maskStrings(src);
  const pkg = /\bpackage\s+([\w.]+)\s*;/.exec(src)?.[1] ?? "";
  const qualify = (name: string) => (pkg ? `${pkg}.${name}` : name);
  const lineAt = (index: number) => src.slice(0, index).split("\n").length;

  // A small brace-aware walker over `message` / `enum` / `service` blocks.
  const blockEnd = (open: number): number => {
    let depth = 0;
    for (let i = open; i < code.length; i += 1) {
      if (code[i] === "{") depth += 1;
      else if (code[i] === "}") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return src.length;
  };

  const readEnum = (name: string, start: number, open: number, end: number) => {
    const body = src.slice(open + 1, end);
    const values: ProtoEnum["values"] = [];
    for (const match of body.matchAll(/(?:^|[;{}\s])([A-Za-z_]\w*)\s*=\s*(-?\d+)\s*(?:\[[^\]]*\])?\s*;/g)) {
      if (match[1] === "option" || match[1] === "reserved") continue;
      values.push({ name: match[1]!, number: Number(match[2]) });
    }
    surface.enums.set(qualify(name), { name, values, file, line: lineAt(start) });
  };

  const readMessage = (name: string, start: number, open: number, end: number) => {
    const fields: ProtoField[] = [];
    let i = open + 1;
    // Nested blocks first, so their fields are not read as the parent's.
    let flat = "";
    while (i < end) {
      const rest = src.slice(i, end);
      const nestedMatch = /^\s*(message|enum)\s+(\w+)\s*\{/.exec(rest);
      if (nestedMatch) {
        const nestedOpen = i + nestedMatch[0].length - 1;
        const nestedEnd = blockEnd(nestedOpen);
        if (nestedMatch[1] === "message") readMessage(`${name}.${nestedMatch[2]}`, i, nestedOpen, nestedEnd);
        else readEnum(`${name}.${nestedMatch[2]}`, i, nestedOpen, nestedEnd);
        flat += " ".repeat(nestedEnd + 1 - i).replace(/ /g, (c, k) => (src[i + k] === "\n" ? "\n" : c));
        i = nestedEnd + 1;
        continue;
      }
      flat += src[i];
      i += 1;
    }
    // Statements at bracket depth 0: `[...]` options may hold braces (`{gte: 0}`), `oneof x {` / `}` open and close groups.
    const statements: string[] = [];
    let current = "";
    let brackets = 0;
    const flatCode = maskStrings(flat);
    for (let k = 0; k < flat.length; k += 1) {
      const char = flatCode[k]!;
      if (char === "[") brackets += 1;
      else if (char === "]") brackets = Math.max(0, brackets - 1);
      current += flat[k];
      if (brackets === 0 && (char === ";" || char === "{" || char === "}")) {
        statements.push(current);
        current = "";
      }
    }
    let oneof: string | undefined;
    for (const statement of statements) {
      const trimmed = statement.trim();
      const oneofOpen = /^oneof\s+(\w+)\s*\{$/.exec(trimmed);
      if (oneofOpen) {
        oneof = oneofOpen[1];
        continue;
      }
      if (trimmed === "}") {
        oneof = undefined;
        continue;
      }
      const field = /^(repeated|optional|required)?\s*([\w.]+(?:\s*<\s*[\w.]+\s*,\s*[\w.]+\s*>)?)\s+(\w+)\s*=\s*(\d+)\s*(\[[\s\S]*\])?\s*;$/.exec(trimmed);
      if (!field || field[2] === "option" || field[2] === "reserved" || field[2] === "extensions") continue;
      const options = field[5] ?? "";
      const jsonName = /json_name\s*=\s*"([^"]+)"/.exec(options)?.[1] ?? protoJsonName(field[3]!);
      // Only the `(validate.rules)` option: `deprecated = true` beside it is no constraint.
      // Every `(validate.rules)` option of the field, merged: a second one adds a constraint too.
      const rules = options
        ? splitTopLevel(options.trim().slice(1, -1)).map((part) => part.trim()).filter((part) => part.startsWith("(validate.rules)")).map((part) => part.slice("(validate.rules)".length)).join(",")
        : "";
      fields.push({
        name: field[3]!,
        number: Number(field[4]),
        type: squash(field[2]!),
        label: (field[1] as ProtoField["label"]) ?? "",
        jsonName,
        rules: squash(rules),
        ...(oneof ? { oneof } : {}),
      });
    }
    surface.messages.set(qualify(name), { name, fields, file, line: lineAt(start) });
  };

  const readService = (service: string, open: number, end: number) => {
    let i = open + 1;
    const rpcPattern = /rpc\s+(\w+)\s*\(\s*(stream\s+)?([\w.]+)\s*\)\s*returns\s*\(\s*(stream\s+)?([\w.]+)\s*\)\s*(\{|;)/g;
    rpcPattern.lastIndex = i;
    for (let match = rpcPattern.exec(src); match && match.index < end; match = rpcPattern.exec(src)) {
      let http = "";
      let body = "";
      if (match[6] === "{") {
        const optOpen = match.index + match[0].length - 1;
        const optEnd = blockEnd(optOpen);
        const options = src.slice(optOpen + 1, optEnd);
        const rule = /\(google\.api\.http\)\s*=\s*\{([\s\S]*?)\}\s*;/.exec(options)?.[1] ?? "";
        const verb = /\b(get|post|put|patch|delete)\s*:\s*"([^"]*)"/.exec(rule);
        if (verb) http = `${verb[1]!.toUpperCase()} ${verb[2]}`;
        body = /\bbody\s*:\s*"([^"]*)"/.exec(rule)?.[1] ?? "";
        rpcPattern.lastIndex = optEnd + 1;
      }
      const qualifyType = (type: string) => (type.includes(".") ? type : qualify(type));
      surface.rpcs.set(qualify(`${service}/${match[1]}`), {
        service,
        name: match[1]!,
        request: qualifyType(match[3]!),
        response: qualifyType(match[5]!),
        ...(match[2] ? { requestStream: true } : {}),
        ...(match[4] ? { responseStream: true } : {}),
        http,
        body,
        file,
        line: lineAt(match.index),
      });
      i = rpcPattern.lastIndex;
    }
  };

  const top = /\b(message|enum|service)\s+(\w+)\s*\{/g;
  for (let match = top.exec(src); match; match = top.exec(src)) {
    const open = match.index + match[0].length - 1;
    const end = blockEnd(open);
    if (match[1] === "message") readMessage(match[2]!, match.index, open, end);
    else if (match[1] === "enum") readEnum(match[2]!, match.index, open, end);
    else readService(match[2]!, open, end);
    top.lastIndex = end + 1;
  }
  return surface;
}

export interface ProtoChange {
  changeId: string;
  /** `rpc:pkg.Svc/Rpc`, `message:pkg.M`, `field:pkg.M.f`, `enum:pkg.E`, `enumValue:pkg.E.V`. */
  schemaRef: string;
  /** Readable name: `Users.ListUsers`, `User.email`. */
  name: string;
  change: ExportChangeKind;
  effect: ExportChangeEffect;
  before?: string;
  after?: string;
  file: string;
  line: number;
  /** The names base's generated code used (an explicit `json_name` included). */
  names?: { ts: string[]; go: string[] };
}

const shortName = (qualified: string, pkg: string) => (pkg && qualified.startsWith(`${pkg}.`) ? qualified.slice(pkg.length + 1) : qualified);
const pkgOf = (key: string, name: string) => key.slice(0, key.length - name.length).replace(/\.$/, "");

/** Whether `after` validate rules are stricter than `before` (any added constraint counts; dropping `ignore_empty` too). */
/** `.string={ignore_empty:true,uuid:true}` → `{ "string.ignore_empty": "true", "string.uuid": "true" }`. */
export function parseValidateRules(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (body: string, prefix: string) => {
    for (const part of splitTopLevel(body)) {
      const match = /^\s*\.?([\w.]+)\s*[:=]\s*([\s\S]*)$/.exec(part);
      if (!match) continue;
      const key = prefix ? `${prefix}.${match[1]}` : match[1]!;
      const value = match[2]!.trim();
      // An empty message (`duration.gte = {}`, zero) is a constraint of its own.
      if (value.startsWith("{") && value.endsWith("}") && value.slice(1, -1).trim()) walk(value.slice(1, -1), key);
      else out.set(key, value);
    }
  };
  walk(text.trim(), "");
  return out;
}

const LOWER_BOUNDS = /(?:^|\.)(gte|gt|min_len|min_bytes|min_items|min_pairs|min_runes)$/;
const UPPER_BOUNDS = /(?:^|\.)(lte|lt|max_len|max_bytes|max_items|max_pairs|max_runes)$/;

/**
 * Whether head's validate rules reject something base accepted:
 * a new constraint, `ignore_empty` dropped, a raised lower / lowered upper
 * bound, or another changed value whose direction cannot be told. Removing a
 * constraint, loosening a bound or reordering is not a tightening.
 */
function rulesTightened(before: string, after: string): boolean {
  if (before === after) return false;
  const base = parseValidateRules(before);
  const head = parseValidateRules(after);
  for (const [key, value] of head) {
    const old = base.get(key);
    if (/ignore_empty$/.test(key)) continue;
    if (old === undefined) return true;
    if (old === value) continue;
    // Integers compared exactly (64-bit bounds beyond 2^53), others as numbers.
    const integers = /^-?\d+$/.test(old) && /^-?\d+$/.test(value);
    const a = Number(old);
    const b = Number(value);
    if (integers || (Number.isFinite(a) && Number.isFinite(b))) {
      const raised = integers ? BigInt(value) > BigInt(old) : b > a;
      const lowered = integers ? BigInt(value) < BigInt(old) : b < a;
      if (LOWER_BOUNDS.test(key) && raised) return true;
      if (UPPER_BOUNDS.test(key) && lowered) return true;
      if (LOWER_BOUNDS.test(key) || UPPER_BOUNDS.test(key)) continue;
    }
    return true;
  }
  for (const [key, value] of base) {
    if (/ignore_empty$/.test(key) && value === "true" && head.get(key) !== "true") return true;
  }
  return false;
}

/** Base → head changes of a proto surface (§2.6.4). Additions are not changes. */
export function diffProtoSurface(base: ProtoSurface, head: ProtoSurface): ProtoChange[] {
  const out: ProtoChange[] = [];
  let seq = 0;
  const push = (change: Omit<ProtoChange, "changeId">) => out.push({ changeId: `p${(seq += 1)}`, ...change });

  for (const [key, rpc] of base.rpcs) {
    const pkg = pkgOf(key, `${rpc.service}/${rpc.name}`);
    const name = `${rpc.service}.${rpc.name}`;
    const after = head.rpcs.get(key);
    const ref = `rpc:${key}`;
    if (!after) {
      push({ schemaRef: ref, name, change: "removed", effect: "deploy", before: `rpc ${rpc.name}(${shortName(rpc.request, pkg)}) returns (${shortName(rpc.response, pkg)})`, file: rpc.file, line: rpc.line });
      continue;
    }
    const streams = (side: ProtoRpc) => `${side.requestStream ? 1 : 0}${side.responseStream ? 1 : 0}`;
    const signature = (side: ProtoRpc) =>
      `(${side.requestStream ? "stream " : ""}${shortName(side.request, pkg)}) returns (${side.responseStream ? "stream " : ""}${shortName(side.response, pkg)})`;
    if (after.request !== rpc.request || after.response !== rpc.response || streams(after) !== streams(rpc)) {
      push({
        schemaRef: ref, name, change: "signature", effect: "deploy",
        before: signature(rpc),
        after: signature(after),
        file: after.file, line: after.line,
      });
    }
    if (after.http !== rpc.http || after.body !== rpc.body) {
      push({
        schemaRef: ref, name, change: "endpoint", effect: "deploy",
        before: [rpc.http, rpc.body ? `body: "${rpc.body}"` : ""].filter(Boolean).join(" "),
        after: [after.http, after.body ? `body: "${after.body}"` : ""].filter(Boolean).join(" "),
        file: after.file, line: after.line,
      });
    }
  }

  for (const [key, message] of base.messages) {
    const after = head.messages.get(key);
    const name = message.name;
    if (!after) {
      push({ schemaRef: `message:${key}`, name, change: "removed", effect: "deploy", before: `message ${name}`, file: message.file, line: message.line });
      continue;
    }
    const typeParts = message.name.split(".");
    const goFieldName = (name: string) => name.split("_").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
    for (const field of message.fields) {
      const ref = `field:${key}.${field.name}`;
      // What base's generated code calls the field: its JSON name may have been explicit.
      const names = { ts: [`${typeParts.join("")}.${field.jsonName}`], go: [`${typeParts.join("_")}.${goFieldName(field.name)}`] };
      const fieldName = `${name}.${field.jsonName}`;
      const headField = after.fields.find((candidate) => candidate.name === field.name) ?? after.fields.find((candidate) => candidate.number === field.number);
      if (!headField || headField.name !== field.name && headField.jsonName !== field.jsonName) {
        push({ schemaRef: ref, name: fieldName, names, change: "removed", effect: "deploy", before: `${field.label ? `${field.label} ` : ""}${field.type} ${field.name} = ${field.number}`, file: after.file, line: after.line });
        continue;
      }
      if (headField.type !== field.type || headField.number !== field.number || (headField.label === "repeated") !== (field.label === "repeated") || headField.jsonName !== field.jsonName) {
        push({
          schemaRef: ref, name: fieldName, names, change: "signature", effect: "deploy",
          before: `${field.label ? `${field.label} ` : ""}${field.type} ${field.name} = ${field.number}${field.jsonName !== protoJsonName(field.name) ? ` [json_name="${field.jsonName}"]` : ""}`,
          after: `${headField.label ? `${headField.label} ` : ""}${headField.type} ${headField.name} = ${headField.number}${headField.jsonName !== protoJsonName(headField.name) ? ` [json_name="${headField.jsonName}"]` : ""}`,
          file: after.file, line: after.line,
        });
        continue;
      }
      if (rulesTightened(field.rules, headField.rules)) {
        push({ schemaRef: ref, name: fieldName, names, change: "constraint", effect: "deploy", before: field.rules || "（无校验）", after: headField.rules, file: after.file, line: after.line });
      }
      if (field.label === "optional" && headField.label !== "optional") {
        push({ schemaRef: ref, name: fieldName, names, change: "default", effect: "deploy", before: "optional（可区分未设置）", after: "非 optional（未设置读作零值）", file: after.file, line: after.line });
      }
    }
  }

  for (const [key, enumeration] of base.enums) {
    const after = head.enums.get(key);
    if (!after) {
      push({ schemaRef: `enum:${key}`, name: enumeration.name, change: "removed", effect: "deploy", before: `enum ${enumeration.name}`, file: enumeration.file, line: enumeration.line });
      continue;
    }
    const zeroBefore = enumeration.values.find((value) => value.number === 0)?.name;
    const zeroAfter = after.values.find((value) => value.number === 0)?.name;
    if (zeroBefore && zeroAfter && zeroBefore !== zeroAfter) {
      push({ schemaRef: `enum:${key}`, name: enumeration.name, change: "default", effect: "deploy", before: `${zeroBefore} = 0`, after: `${zeroAfter} = 0`, file: after.file, line: after.line });
    }
    for (const value of enumeration.values) {
      const headValue = after.values.find((candidate) => candidate.name === value.name);
      if (!headValue) {
        push({ schemaRef: `enumValue:${key}.${value.name}`, name: `${enumeration.name}.${value.name}`, change: "removed", effect: "deploy", before: `${value.name} = ${value.number}`, file: after.file, line: after.line });
      } else if (headValue.number !== value.number && value.number !== 0 && headValue.number !== 0) {
        push({ schemaRef: `enumValue:${key}.${value.name}`, name: `${enumeration.name}.${value.name}`, change: "signature", effect: "deploy", before: `${value.name} = ${value.number}`, after: `${headValue.name} = ${headValue.number}`, file: after.file, line: after.line });
      }
    }
  }
  return out;
}

/**
 * The names a consumer's code uses for an element (§2.6.5): generated TS
 * (grpc-gateway TS) and Go (protoc-gen-go / grpc). Nested `A.B` is `AB` in
 * TS and `A_B` in Go; a field is the TS json name and the Go CamelCase name.
 */
export function generatedNames(change: Pick<ProtoChange, "schemaRef">): { ts: string[]; go: string[]; http?: string } {
  const [kind, rest = ""] = change.schemaRef.split(/:(.*)/s);
  const local = (qualified: string) => qualified.split(".").filter((part) => /^[A-Z]/.test(part));
  const tsType = (parts: string[]) => parts.join("");
  const goType = (parts: string[]) => parts.join("_");
  const goField = (name: string) => name.split("_").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
  if (kind === "rpc") {
    const [qualifiedService = "", rpc = ""] = rest.split("/");
    const service = qualifiedService.split(".").pop() ?? "";
    return { ts: [`${service}.${rpc}`], go: [`${service}Client.${rpc}`, `${service}Server.${rpc}`] };
  }
  if (kind === "message" || kind === "enum") {
    const parts = local(rest);
    return { ts: [tsType(parts)], go: [goType(parts)] };
  }
  if (kind === "field") {
    const segments = rest.split(".");
    const field = segments.pop() ?? "";
    const parts = local(segments.join("."));
    return { ts: [`${tsType(parts)}.${protoJsonName(field)}`], go: [`${goType(parts)}.${goField(field)}`] };
  }
  if (kind === "enumValue") {
    const segments = rest.split(".");
    const value = segments.pop() ?? "";
    const parts = local(segments.join("."));
    // protoc-gen-go prefixes a value with its enum's parent: `User_ADMIN` for `User.Role.ADMIN`,
    // `Role_ADMIN` for a top-level `Role`.
    const goPrefix = parts.length > 1 ? goType(parts.slice(0, -1)) : goType(parts);
    return { ts: [`${tsType(parts)}.${value}`], go: [`${goPrefix}_${value}`] };
  }
  return { ts: [], go: [] };
}

/** A `google.api.http` path template as a regex over a URL literal (`/users/{id}` → `/users/[^/]+`), for the text fallback. */
export function httpTemplatePattern(http: string): RegExp | undefined {
  const path = http.split(" ")[1];
  if (!path) return undefined;
  const escaped = path
    .split(/(\{[^}]+\})/)
    // A placeholder may be filled in by concatenation (`'/users/' + id`): zero characters match too.
    .map((part) => (part.startsWith("{") ? "[^/'\"`?]*" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`${escaped}(?![\\w/])`);
}
