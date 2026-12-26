/**
 * First-class log and diagnostic redaction built on `@logtape/redaction`.
 *
 * Shared by:
 * - {@link ./logging.ts} (LogTape sinks wrapped with `redactByField` + formatters wrapped with `redactByPattern`)
 * - {@link ./logReport.ts} (bundle-time redaction for raw stdout/stderr logs, settings, and live health)
 *
 * Keeps PetPlay diagnostics intact (e.g. `capture restore token present`, `appKey`, `passthroughKey`,
 * keyboard `key`, `addressBook`, loopback/LAN IPs) while scrubbing local home paths, OS/VRChat
 * usernames, this and other machines' names, VRChat user/world/instance IDs, public peer IPs, JWTs,
 * email addresses, bearer tokens, and credential/identity fields.
 */
import {
  EMAIL_ADDRESS_PATTERN,
  type FieldPatterns,
  JWT_PATTERN,
  type RedactionPattern,
} from "@logtape/redaction";
import { join } from "@std/path";
import { logsDir, stateDir } from "./appPaths.ts";

export type RedactOptions = {
  /** Override home directory to scrub (defaults to `HOME` / `USERPROFILE`). */
  homeDir?: string | null;
  /** Override OS username to scrub in path/env contexts (defaults to `USER` / `USERNAME`). */
  username?: string | null;
  /** Override this machine's names (defaults to the host name and its variants). */
  machineNames?: readonly string[];
  /** Additional user/peer/machine names to scrub as whole tokens. */
  extraNames?: readonly string[];
  /** Also scrub registered runtime sensitive values (default: true). */
  includeRegistered?: boolean;
};

export type RedactStructuredOptions = RedactOptions & {
  /** Scrub personal/peer identity keys like `displayName`, `userId`, `worldName` (default: true). */
  scrubIdentityKeys?: boolean;
};

/**
 * Explicitly mark a value as redacted when logging:
 * ```ts
 * log.info("peer joined: {name}", { name: redact(peer.displayName) });
 * log.debug("auth header {token}", { token: redact(secret, "token") });
 * ```
 */
export function redact(_value: unknown, label?: string): string {
  return label ? `<redacted:${label}>` : "<redacted>";
}

/** Keys whose values are always scrubbed as secrets/credentials. */
export const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|apikey|api_key|auth|credential)/i;

/** Keys whose values identify people, accounts, worlds, or peer keys. */
export const IDENTITY_KEY_RE =
  /^(displayName|userName|username|userId|personId|worldName|instanceId|instanceTopic|publicKey|fingerprint|pinnedFingerprint|machine|machineName|hostname|computerName|windowTitle)$/i;

/**
 * `@logtape/redaction` field patterns for `redactByField()`.
 * Deliberately avoids overly broad `/key/i` and `/address/i` from LogTape's default list so
 * PetPlay's `appKey`, `passthroughKey`, keyboard `key`, and `addressBook` stay intact.
 */
export const PETPLAY_REDACT_FIELDS: FieldPatterns = [
  SENSITIVE_KEY_RE,
  IDENTITY_KEY_RE,
];

/** Runtime registry of sensitive literal values (e.g. peer display names or session secrets). */
const registeredValues = new Map<string, string>();
let registryVersion = 0;

/**
 * Register a literal sensitive string (at least 3 chars) to be scrubbed from all subsequent log
 * output in this isolate (e.g. a VRChat display name or runtime secret).
 */
export function registerRedactedValue(value: string, replacement = "<redacted>"): void {
  const trimmed = value.trim();
  if (trimmed.length < 3) return;
  registeredValues.set(trimmed, replacement);
  registryVersion++;
}

/** Remove a previously registered literal from the runtime redaction table. */
export function unregisterRedactedValue(value: string): void {
  if (registeredValues.delete(value.trim())) registryVersion++;
}

/** Clear all runtime-registered redaction literals. */
export function clearRedactedValues(): void {
  if (registeredValues.size > 0) {
    registeredValues.clear();
    registryVersion++;
  }
}

/** Monotonic version counter bumped whenever registered redaction values change. */
export function getRedactionRegistryVersion(): number {
  return registryVersion;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readEnvSafe(name: string): string | undefined {
  try {
    const v = Deno.env.get(name);
    return v == null || v === "" ? undefined : v;
  } catch {
    return undefined;
  }
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 192 && b === 168) ||
    (a === 172 && b! >= 16 && b! <= 31) || (a === 169 && b === 254);
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  return lower === "::1" || lower === "::" || lower.startsWith("fe80:") ||
    lower.startsWith("fc") || lower.startsWith("fd");
}

/** Host names that identify nobody and would mangle ordinary log text. */
const GENERIC_MACHINE_NAMES = new Set([
  "localhost",
  "petplay",
  "linux",
  "windows",
  "steamos",
  "steamdeck",
  "steam",
  "steamvr",
  "openvr",
  "openxr",
  "vrchat",
  "desktop",
  // Distributions' default host names, which are also how a log says what it runs on.
  "cachyos",
  "archlinux",
  "arch",
  "bazzite",
  "fedora",
  "ubuntu",
  "debian",
  "nixos",
]);

let ownMachineNames: string[] | null = null;

/** This machine's host name, its first label, and Windows' other spellings of it. */
function localMachineNames(): readonly string[] {
  if (ownMachineNames) return ownMachineNames;
  let host = "";
  try {
    host = Deno.hostname();
  } catch {
    // No permission or no name; the environment may have it.
  }
  // COMPUTERNAME is the NetBIOS name: at most 15 characters of the host name.
  const names = [host, host.slice(0, 15), readEnvSafe("COMPUTERNAME"), readEnvSafe("HOSTNAME")];
  return ownMachineNames = names.flatMap((name) => name ? [name, name.split(".")[0]!] : []);
}

function usableNames(names: readonly string[]): string[] {
  return [...new Set(names.map((n) => n.trim()).filter((n) => n.length >= 3))]
    .sort((a, b) => b.length - a.length);
}

/**
 * Where a name may start: not inside a word, but right after a color code or an escaped newline in
 * JSON text, whose last letter is not part of a word.
 */
const NAME_START = "(?<=^|[^\\p{L}\\p{N}_]|\\\\[nrt]|\\x1b\\[[0-9;]*m)";
/** `HOMEPC2` is monitor 2 of HOMEPC (`petplay/householdDesktops.ts`). */
const NAME_END = "(?=\\d*(?:$|[^\\p{L}\\p{N}_]))";
const MACHINE_START = "(?<=^|[^\\p{L}\\p{N}]|\\\\[nrt]|\\x1b\\[[0-9;]*m)";
const MACHINE_END = "(?!\\p{L})";

function nameSource(name: string): string {
  // As it is, and as JSON text has it.
  const spellings = new Set([name, JSON.stringify(name).slice(1, -1)]);
  return `(?:${[...spellings].map(escapeRegExp).join("|")})`;
}

/** Static `@logtape/redaction` patterns for VRChat IDs, public peer IPs, tokens, and emails. */
export const STATIC_PETPLAY_REDACTION_PATTERNS: readonly RedactionPattern[] = [
  // Remaining /home/<user>, /Users/<user>, or C:\Users\<user> paths.
  { pattern: /(\/home\/|\/Users\/)([^/\s"'`<>]+)/g, replacement: "$1<user>" },
  // Backslashes are doubled in JSON text.
  { pattern: /([A-Za-z]:[\\/]{1,4}Users[\\/]{1,4})([^\\/\s"'`<>]+)/gi, replacement: "$1<user>" },
  // VRChat user IDs, world/instance IDs, and instance topics.
  {
    pattern: /\busr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    replacement: "usr_<redacted>",
  },
  {
    pattern: /\bwrld_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?::[^\s"'`,)]+)?/gi,
    replacement: "wrld_<redacted>",
  },
  {
    pattern: /\bvrc-inst-[0-9a-f]{8,}\b/gi,
    replacement: "vrc-inst-<redacted>",
  },
  // Public peer IP addresses in iroh link diagnostics (keep loopback / LAN addresses).
  {
    pattern: /\bip:(\d{1,3}(?:\.\d{1,3}){3})(:\d+)?\b/g,
    replacement: (full: string, ip: string, port = "") =>
      isPrivateIpv4(ip) ? full : `ip:<redacted>${port}`,
  },
  {
    pattern: /\bip:\[([0-9a-fA-F:]+)\](:\d+)?/g,
    replacement: (full: string, ip: string, port = "") =>
      isPrivateIpv6(ip) ? full : `ip:[<redacted>]${port}`,
  },
  // Other public addresses, told from version numbers by their port.
  {
    pattern: /(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(:\d{2,5})\b/g,
    replacement: (full: string, ip: string, port: string) =>
      isPrivateIpv4(ip) ? full : `<redacted>${port}`,
  },
  {
    pattern: /\[([0-9a-fA-F]{1,4}:[0-9a-fA-F:]+)\](:\d{2,5})\b/g,
    replacement: (full: string, ip: string, port: string) =>
      isPrivateIpv6(ip) ? full : `[<redacted>]${port}`,
  },
  // Authorization headers, Bearer tokens, and JWTs.
  { pattern: /(Authorization\s*:\s*Bearer\s+)[^\s"'`]+/gi, replacement: "$1<redacted>" },
  { pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/g, replacement: "$1<redacted>" },
  JWT_PATTERN,
  EMAIL_ADDRESS_PATTERN,
  // KEY=VALUE secrets in env dumps (e.g. TOKEN=..., API_KEY=..., PASSWORD=..., SECRET=...).
  {
    pattern: /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|AUTH_KEY|PRIVATE_KEY)[A-Z0-9_]*)=([^\s"'`]+)/gi,
    replacement: "$1=<redacted>",
  },
];

/** The host names to scrub: this machine's, unless `options` says otherwise. */
function machinePatterns(options: RedactOptions): RedactionPattern[] {
  return usableNames(options.machineNames ?? localMachineNames())
    .filter((name) => !GENERIC_MACHINE_NAMES.has(name.toLowerCase()))
    .map((name) => ({
      pattern: new RegExp(`${MACHINE_START}${nameSource(name)}${MACHINE_END}`, "giu"),
      replacement: "<machine>",
    }));
}

/** Builds the complete `@logtape/redaction` pattern list for `redactByPattern()` and `redactText()`. */
export function buildPetplayRedactionPatterns(options: RedactOptions = {}): RedactionPattern[] {
  const patterns: RedactionPattern[] = [];

  const home = options.homeDir !== undefined
    ? options.homeDir
    : (readEnvSafe("HOME") ?? readEnvSafe("USERPROFILE") ?? null);
  if (home && home.length > 2) {
    const normalizedHome = home.replace(/[/\\]+$/, "");
    const variants = new Set<string>([
      normalizedHome,
      normalizedHome.replaceAll("\\", "/"),
      normalizedHome.replaceAll("/", "\\"),
      // JSON text, and file: URLs.
      normalizedHome.replaceAll("\\", "\\\\"),
      encodeURI(normalizedHome.replaceAll("\\", "/")),
    ]);
    // Windows paths are written in any case.
    const flags = /^[A-Za-z]:/.test(normalizedHome) ? "gi" : "g";
    for (const variant of variants) {
      if (variant.length > 2) {
        patterns.push({
          pattern: new RegExp(`${escapeRegExp(variant)}(?!\\w)`, flags),
          replacement: "~",
        });
      }
    }
  }

  patterns.push(...STATIC_PETPLAY_REDACTION_PATTERNS);

  const username = options.username !== undefined
    ? options.username
    : (readEnvSafe("USER") ?? readEnvSafe("USERNAME") ?? null);
  if (username && username.length >= 3) {
    // Only replace OS username in path-like or env-like contexts (avoid mangling English words).
    patterns.push({
      pattern: new RegExp(`([/\\\\=:])${escapeRegExp(username)}(?=[/\\\\\\s"'&,:;]|$)`, "g"),
      replacement: "$1<user>",
    });
    // user@host
    patterns.push({
      pattern: new RegExp(`${NAME_START}${escapeRegExp(username)}(?=@)`, "gu"),
      replacement: "<user>",
    });
  }

  patterns.push(...machinePatterns(options));

  // Runtime-registered sensitive values (longest first to avoid partial matches).
  if (options.includeRegistered !== false && registeredValues.size > 0) {
    const entries = [...registeredValues.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [needle, replacement] of entries) {
      patterns.push({
        pattern: new RegExp(`${NAME_START}${nameSource(needle)}${NAME_END}`, "giu"),
        replacement,
      });
    }
  }

  // Caller-supplied extra names (e.g. peer/self display names collected from liveHealth).
  for (const name of usableNames(options.extraNames ?? [])) {
    patterns.push({
      pattern: new RegExp(`${NAME_START}${nameSource(name)}${NAME_END}`, "giu"),
      replacement: "<user>",
    });
  }

  return patterns;
}

const DEFAULT_OPTIONS: RedactOptions = {};
/** Patterns are built once per options object: `redactText` runs on every line of output. */
const builtPatterns = new WeakMap<RedactOptions, { version: number; patterns: RedactionPattern[] }>();

function patternsFor(options: RedactOptions): RedactionPattern[] {
  const built = builtPatterns.get(options);
  if (built && built.version === registryVersion) return built.patterns;
  const patterns = buildPetplayRedactionPatterns(options);
  builtPatterns.set(options, { version: registryVersion, patterns });
  return patterns;
}

/**
 * Scrubs local home paths, OS/VRChat usernames, machine names, VRChat IDs, public peer IPs,
 * JWTs, emails, bearer tokens, env secrets, and registered sensitive strings from free-form text.
 */
export function redactText(text: string, options: RedactOptions = DEFAULT_OPTIONS): string {
  if (!text) return text;
  let out = text;
  for (const { pattern, replacement } of patternsFor(options)) {
    out = typeof replacement === "function"
      ? out.replace(pattern, replacement)
      : out.replace(pattern, replacement);
  }
  return out;
}

/** Returns true if a structured property key should have its value replaced with `<redacted>`. */
export function isRedactedKey(key: string, scrubIdentityKeys = true): boolean {
  return SENSITIVE_KEY_RE.test(key) || (scrubIdentityKeys && IDENTITY_KEY_RE.test(key));
}

/** A chunk longer than this without a newline is written out as it is so far. */
const MAX_PARTIAL_LINE = 64 * 1024;

/**
 * Redacts a stream of output line by line, so a name split over two chunks is still found. `push`
 * returns the lines completed so far; `flush` the unfinished last one. One per stream.
 */
export function logLineRedactor(options: RedactOptions = DEFAULT_OPTIONS): {
  push: (chunk: Uint8Array) => Uint8Array;
  flush: () => Uint8Array;
} {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let carry = "";
  return {
    push: (chunk) => {
      carry += decoder.decode(chunk, { stream: true });
      const end = carry.length > MAX_PARTIAL_LINE ? carry.length : carry.lastIndexOf("\n") + 1;
      const done = carry.slice(0, end);
      carry = carry.slice(end);
      return encoder.encode(redactText(done, options));
    },
    flush: () => {
      const rest = carry + decoder.decode();
      carry = "";
      return encoder.encode(redactText(rest, options));
    },
  };
}

/**
 * Collects the names of people (`displayName`) and machines (`machine`) from a JSON snapshot such
 * as `/health/actors` or the trust store, to scrub them from text too.
 */
export function collectIdentityNames(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectIdentityNames(item, out);
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if ((key === "displayName" || key === "machine") && typeof entry === "string") {
      // `rdp/vrchatSource.ts` calls its machine `HOMEPC · VRChat`.
      const name = entry.replace(/ · VRChat$/, "").trim();
      if (name.length >= 3 && !GENERIC_MACHINE_NAMES.has(name.toLowerCase())) out.add(name);
    } else if (entry && typeof entry === "object") {
      collectIdentityNames(entry, out);
    }
  }
}

/** Recursively scrubs secrets, user/peer identities, and local paths from JSON-like values. */
export function redactStructured(
  value: unknown,
  options: RedactStructuredOptions = DEFAULT_OPTIONS,
): unknown {
  const scrubIdentity = options.scrubIdentityKeys ?? true;
  if (typeof value === "string") return redactText(value, options);
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactStructured(item, options));
  }
  const out: Record<string, unknown> = {};
  // A shared window (`petplay/displayShare.ts`) is named by its title.
  const isWindow = typeof (value as Record<string, unknown>).windowId === "string";
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isWindow && scrubIdentity && (key === "name" || key === "title")) {
      out[key] = entry == null ? entry : "<redacted>";
      continue;
    }
    if (isRedactedKey(key, scrubIdentity)) {
      out[key] = entry == null ? entry : "<redacted>";
      continue;
    }
    out[key] = redactStructured(entry, options);
  }
  return out;
}

/** Bump this when adding new redaction rules that should retroactively re-sanitize old logs. */
export const LOG_REDACTION_MIGRATION_VERSION = 2;
const MIGRATION_MARKER_FILENAME = "log-redaction-migration.json";
/** Skip unexpectedly huge files during startup migration so boot never stalls. */
const MAX_MIGRATION_FILE_BYTES = 32 * 1024 * 1024;

export type MigrateExistingLogsOptions = {
  logsDirectory?: string;
  stateDirectory?: string;
  redact?: RedactOptions;
  /** Force re-running even if the version marker is already up to date. */
  force?: boolean;
};

export type MigrateExistingLogsResult = {
  skipped: boolean;
  scanned: number;
  rewritten: number;
};

function sanitizeJsonlContent(content: string, options: RedactOptions): string {
  const lines = content.split("\n");
  const structured = { ...options, scrubIdentityKeys: true };
  let changed = false;
  const out = lines.map((line) => {
    if (!line.trim()) return line;
    try {
      const parsed = JSON.parse(line);
      const redacted = redactStructured(parsed, structured);
      const next = JSON.stringify(redacted);
      if (next !== line) changed = true;
      return next;
    } catch {
      const next = redactText(line, options);
      if (next !== line) changed = true;
      return next;
    }
  });
  return changed ? out.join("\n") : content;
}

/**
 * One-time startup migration that retroactively sanitizes preexisting `.log` and `.jsonl` files
 * in `logsDir()` when a user updates to a build with newer redaction rules.
 *
 * Gated by a versioned marker in `stateDir()`, best-effort (never throws or blocks startup),
 * and skips files that are locked by another running instance or exceed 32 MiB.
 */
export function migrateExistingLogs(
  options: MigrateExistingLogsOptions = {},
): MigrateExistingLogsResult {
  if (!options.force && readEnvSafe("PETPLAY_LOG_REDACT") === "0") {
    return { skipped: true, scanned: 0, rewritten: 0 };
  }

  const sDir = options.stateDirectory ?? stateDir();
  const lDir = options.logsDirectory ?? logsDir();
  const markerPath = join(sDir, MIGRATION_MARKER_FILENAME);

  if (!options.force) {
    try {
      const parsed = JSON.parse(Deno.readTextFileSync(markerPath)) as { version?: number };
      if (
        typeof parsed?.version === "number" &&
        parsed.version >= LOG_REDACTION_MIGRATION_VERSION
      ) {
        return { skipped: true, scanned: 0, rewritten: 0 };
      }
    } catch {
      // No marker yet or unreadable; proceed with migration.
    }
  }

  let entries: Deno.DirEntry[];
  try {
    entries = [...Deno.readDirSync(lDir)];
  } catch {
    // No logs directory yet; write marker so future boots don't re-check.
    writeMigrationMarker(sDir, markerPath);
    return { skipped: false, scanned: 0, rewritten: 0 };
  }

  const redactOpts = options.redact ?? {};
  let scanned = 0;
  let rewritten = 0;
  let anyFailed = false;

  for (const entry of entries) {
    if (!entry.isFile) continue;
    const isJsonl = entry.name.endsWith(".jsonl");
    const isLog = entry.name.endsWith(".log");
    if (!isJsonl && !isLog) continue;

    const fullPath = join(lDir, entry.name);
    scanned++;
    try {
      const stat = Deno.statSync(fullPath);
      if (stat.size === 0 || stat.size > MAX_MIGRATION_FILE_BYTES) continue;
      const raw = Deno.readTextFileSync(fullPath);
      const next = isJsonl ? sanitizeJsonlContent(raw, redactOpts) : redactText(raw, redactOpts);
      if (next === raw) continue;

      const tmpPath = `${fullPath}.redact-tmp`;
      try {
        Deno.writeTextFileSync(tmpPath, next);
        Deno.renameSync(tmpPath, fullPath);
      } catch {
        try {
          Deno.removeSync(tmpPath);
        } catch {
          // Best effort cleanup.
        }
        // Fallback for Windows if rename over an existing file fails.
        Deno.writeTextFileSync(fullPath, next);
      }
      rewritten++;
    } catch {
      // Locked by another running process or unreadable; retry on next boot.
      anyFailed = true;
    }
  }

  if (!anyFailed) {
    writeMigrationMarker(sDir, markerPath);
  }
  return { skipped: false, scanned, rewritten };
}

function writeMigrationMarker(stateDirectory: string, markerPath: string): void {
  try {
    Deno.mkdirSync(stateDirectory, { recursive: true });
    Deno.writeTextFileSync(
      markerPath,
      JSON.stringify(
        {
          version: LOG_REDACTION_MIGRATION_VERSION,
          completedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
    );
  } catch {
    // Best effort; never fail startup over the marker.
  }
}
