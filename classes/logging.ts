/**
 * Structured logging for PetPlay built on `@logtape/logtape`.
 *
 * Every isolate (host process, Deno Worker actor, IPCWorker child process) calls
 * {@link initLogging} — or lazily initializes via {@link getPetplayLogger} — and inherits the
 * same configuration from environment variables:
 *
 * - `PETPLAY_LOG`: level / per-category overrides, e.g. `info,petplay.webxr.overlay=debug,stageforge=warn`
 * - `PETPLAY_LOG_JSONL_PATH`: shared append-only JSONL file written by all isolates (`logs/current.jsonl`)
 * - `PETPLAY_LOG_JSONL=0`: disable JSONL file output
 * - `PETPLAY_LOG_FORMAT`: `text` (default human-readable console), `jsonl`, or `silent`
 *
 * On top of LogTape's levels there is `notice`, between `info` and `warning`: occasional debug
 * information worth showing the user in the headset (`mods/hud-messages/`). {@link logNotice}
 * writes one. LogTape has a fixed set of levels, so inside it a notice is an `info` record with a
 * marker property.
 *
 * The outer log wrappers (`classes/runLog.ts` and `utils/dev-runner.ts`) continue to mirror raw
 * stdout/stderr (including native FFI / OpenVR / Rust helper output) into `current.log`, while
 * every JS log record is also written as structured JSONL to `current.jsonl` for agentic querying
 * via `agentRepl` (`GET /logs`, `POST /logs/level`) or `deno task client logs`.
 */
import {
  configureSync,
  getLogger,
  type Logger,
  type LoggerConfig,
  type LogLevel,
  type LogRecord,
  type Sink,
  type TextFormatter,
} from "@logtape/logtape";
import { redactByField, redactByPattern } from "@logtape/redaction";
import { dirname } from "@std/path";
import type { HudMessageOptions } from "./hudMessageTypes.ts";
import {
  buildPetplayRedactionPatterns,
  clearRedactedValues,
  getRedactionRegistryVersion,
  PETPLAY_REDACT_FIELDS,
  redact,
  type RedactOptions,
  registerRedactedValue,
  unregisterRedactedValue,
} from "./logRedaction.ts";

export type { Logger, LogLevel, LogRecord, RedactOptions };
export {
  clearRedactedValues,
  PETPLAY_REDACT_FIELDS,
  redact,
  redactByField,
  redactByPattern,
  registerRedactedValue,
  unregisterRedactedValue,
};

export const LOG_SPEC_ENV = "PETPLAY_LOG";
export const LOG_JSONL_PATH_ENV = "PETPLAY_LOG_JSONL_PATH";
export const LOG_JSONL_ENABLED_ENV = "PETPLAY_LOG_JSONL";
export const LOG_FORMAT_ENV = "PETPLAY_LOG_FORMAT";
export const LOG_REDACT_ENV = "PETPLAY_LOG_REDACT";

export type ConsoleFormat = "text" | "jsonl" | "silent";

/** LogTape's levels and PetPlay's `notice`. */
export type PetplayLogLevel = LogLevel | "notice";

export type LogLevelRule = {
  category: string[];
  level: PetplayLogLevel;
};

export type ParsedLogSpec = {
  defaultLevel: PetplayLogLevel | null;
  rules: LogLevelRule[];
};

export type InitLoggingOptions = {
  actor?: string;
  jsonlPath?: string | null;
  consoleFormat?: ConsoleFormat;
  spec?: string;
  defaultLevel?: PetplayLogLevel;
  /** Enable `@logtape/redaction` on console & JSONL sinks (default: true, or `PETPLAY_LOG_REDACT=0`). */
  redaction?: boolean | RedactOptions;
};

export type JsonlLogEntry = {
  ts: string;
  lvl: PetplayLogLevel;
  cat: string;
  pid: number;
  actor?: string;
  msg: string;
  props?: Record<string, unknown>;
  /** How a `notice` record wants to be shown. */
  hud?: HudMessageOptions;
};

export type LogConfigSnapshot = {
  actor: string | null;
  pid: number;
  defaultLevel: PetplayLogLevel;
  consoleFormat: ConsoleFormat;
  jsonlPath: string | null;
  overrides: Record<string, PetplayLogLevel>;
};

export type LogQueryOptions = {
  jsonlPath?: string | null;
  category?: string | readonly string[];
  actor?: string | readonly string[];
  minLevel?: PetplayLogLevel | string;
  search?: string;
  since?: string | number | Date;
  limit?: number;
  maxBytes?: number;
};

export type LogQueryResult = {
  path: string | null;
  exists: boolean;
  truncated: boolean;
  totalMatched: number;
  count: number;
  entries: JsonlLogEntry[];
};

export type LogControlHook = {
  setLevel: (category: string | readonly string[], level: string) => LogConfigSnapshot;
  resetLevels: () => LogConfigSnapshot;
  getConfig: () => LogConfigSnapshot;
};

const CONTROL_HOOK_KEY = "__petplayLogControl";

/** Lowest first. */
const LEVELS: readonly PetplayLogLevel[] = [
  "trace",
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "fatal",
];

/** Negative when `a` is the lower level, like a sort comparator. */
export function comparePetplayLogLevel(a: PetplayLogLevel, b: PetplayLogLevel): number {
  return LEVELS.indexOf(a) - LEVELS.indexOf(b);
}

/** The property that makes an `info` record a `notice`; holds its {@link HudMessageOptions}. */
const NOTICE_KEY = "$notice";

function levelOf(record: LogRecord): PetplayLogLevel {
  return record.properties != null && NOTICE_KEY in record.properties ? "notice" : record.level;
}

const LEVEL_ALIASES: Record<string, PetplayLogLevel> = {
  trace: "trace",
  trc: "trace",
  debug: "debug",
  dbg: "debug",
  info: "info",
  inf: "info",
  notice: "notice",
  ntc: "notice",
  warn: "warning",
  warning: "warning",
  wrn: "warning",
  error: "error",
  err: "error",
  fatal: "fatal",
  ftl: "fatal",
  crit: "fatal",
  critical: "fatal",
};

const LEVEL_SHORT: Record<PetplayLogLevel, string> = {
  trace: "TRC",
  debug: "DBG",
  info: "INF",
  notice: "NTC",
  warning: "WRN",
  error: "ERR",
  fatal: "FTL",
};

const ANSI_RESET = "\x1b[0m";
const ANSI_DIM = "\x1b[2m";
const LEVEL_ANSI: Record<PetplayLogLevel, string> = {
  trace: "\x1b[90m",
  debug: "\x1b[36m",
  info: "\x1b[32m",
  notice: "\x1b[35m",
  warning: "\x1b[33m",
  error: "\x1b[31m",
  fatal: "\x1b[1;31m",
};

/** Parse a level name or common alias (`warn`, `err`, `dbg`, `ntc`, etc.). */
export function normalizeLogLevel(input: string): PetplayLogLevel | null {
  const key = input.trim().toLowerCase();
  return LEVEL_ALIASES[key] ?? null;
}

/** Normalize `"petplay.webxr.overlay"` or `["petplay", "webxr", "overlay"]` into a category array. */
export function normalizeCategory(input: string | readonly string[]): string[] {
  if (Array.isArray(input)) {
    return input.flatMap((part) => String(part).split(/[./:]/))
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  return String(input)
    .split(/[./:]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Parse a `PETPLAY_LOG` spec string, e.g.:
 * - `"debug"`
 * - `"info,petplay.webxr.overlay=debug,stageforge=warn"`
 * - `"petplay.openvr:trace"`
 */
export function parseLogSpec(spec: string | undefined | null): ParsedLogSpec {
  const result: ParsedLogSpec = { defaultLevel: null, rules: [] };
  if (!spec) return result;
  for (const rawPart of spec.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const eqIndex = part.indexOf("=");
    const colonIndex = part.indexOf(":");
    const sepIndex = eqIndex !== -1 ? eqIndex : colonIndex;
    if (sepIndex === -1) {
      const level = normalizeLogLevel(part);
      if (level) result.defaultLevel = level;
      continue;
    }
    const rawCat = part.slice(0, sepIndex).trim();
    const rawLevel = part.slice(sepIndex + 1).trim();
    const level = normalizeLogLevel(rawLevel);
    if (!level) continue;
    if (rawCat === "*" || rawCat === "default" || rawCat === "") {
      result.defaultLevel = level;
    } else {
      const category = normalizeCategory(rawCat);
      if (category.length > 0) {
        result.rules.push({ category, level });
      }
    }
  }
  return result;
}

function readEnv(name: string): string | undefined {
  try {
    const value = Deno.env.get(name);
    return value == null || value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

function shouldUseColor(): boolean {
  if (readEnv("NO_COLOR") != null) return false;
  try {
    return Deno.stdout.isTerminal();
  } catch {
    return false;
  }
}

function sanitizeValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > 8192 ? `${value.slice(0, 8192)}…(+${value.length - 8192} chars)` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(value.stack ? { stack: value.stack.slice(0, 4096) } : {}),
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof URL) return value.href;
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  if (depth >= 5) return "[MaxDepth]";
  seen.add(value);
  if (Array.isArray(value)) {
    const slice = value.slice(0, 64).map((item) => sanitizeValue(item, seen, depth + 1));
    if (value.length > 64) slice.push(`…(+${value.length - 64} items)`);
    return slice;
  }
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of value.entries()) {
      if (count++ >= 64) break;
      out[String(k)] = sanitizeValue(v, seen, depth + 1);
    }
    return out;
  }
  if (value instanceof Set) {
    return [...value].slice(0, 64).map((item) => sanitizeValue(item, seen, depth + 1));
  }
  if (ArrayBuffer.isView(value)) {
    return `[${value.constructor.name} byteLength=${value.byteLength}]`;
  }
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (count++ >= 64) break;
    out[k] = sanitizeValue(v, seen, depth + 1);
  }
  return out;
}

function formatMessageText(record: LogRecord): string {
  let out = "";
  for (let i = 0; i < record.message.length; i++) {
    const part = record.message[i];
    if (i % 2 === 0) {
      out += String(part);
    } else if (typeof part === "string") {
      out += part;
    } else if (part instanceof Error) {
      out += part.message;
    } else if (typeof part === "bigint") {
      out += `${part}n`;
    } else {
      try {
        out += JSON.stringify(sanitizeValue(part, new WeakSet(), 0));
      } catch {
        out += String(part);
      }
    }
  }
  return out;
}

function formatCompactPropValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string") {
    const compact = value.length > 160 ? `${value.slice(0, 160)}…` : value;
    return /[\s="]/.test(compact) ? JSON.stringify(compact) : compact;
  }
  if (value instanceof Error) return JSON.stringify(value.message);
  try {
    const encoded = JSON.stringify(sanitizeValue(value, new WeakSet(), 0));
    return encoded.length > 200 ? `${encoded.slice(0, 200)}…` : encoded;
  } catch {
    return String(value);
  }
}

function renderEntry(record: LogRecord, actor: string | null): JsonlLogEntry {
  const msg = formatMessageText(record);
  const { [NOTICE_KEY]: hud, ...rawProps } = record.properties ?? {};
  let props: Record<string, unknown> | undefined;
  if (Object.keys(rawProps).length > 0) {
    const cleaned = sanitizeValue(rawProps, new WeakSet(), 0) as Record<string, unknown>;
    if (Object.keys(cleaned).length > 0) props = cleaned;
  }
  const entry: JsonlLogEntry = {
    ts: new Date(record.timestamp).toISOString(),
    lvl: levelOf(record),
    cat: record.category.join("."),
    pid: Deno.pid,
    msg,
  };
  if (actor) entry.actor = actor;
  if (props) entry.props = props;
  if (hud != null && Object.keys(hud).length > 0) entry.hud = hud as HudMessageOptions;
  return entry;
}

function formatHumanLine(record: LogRecord, useColor: boolean): string {
  const level = levelOf(record);
  const levelTag = LEVEL_SHORT[level] ?? level.toUpperCase();
  const cat = record.category.join(".");
  const msg = formatMessageText(record);
  let propSuffix = "";
  const rawProps = record.properties;
  if (rawProps) {
    const keys = Object.keys(rawProps);
    if (keys.length > 0) {
      // Skip keys that were already interpolated directly into the template string.
      const template = typeof record.rawMessage === "string" ? record.rawMessage : "";
      const extras: string[] = [];
      for (const key of keys) {
        if (key === NOTICE_KEY || template.includes(`{${key}}`)) continue;
        extras.push(`${key}=${formatCompactPropValue(rawProps[key])}`);
      }
      if (extras.length > 0) {
        propSuffix = ` ${extras.join(" ")}`;
      }
    }
  }
  if (useColor) {
    const color = LEVEL_ANSI[level] ?? "";
    return `${color}${levelTag}${ANSI_RESET} ${ANSI_DIM}[${cat}]${ANSI_RESET} ${msg}${
      propSuffix ? `${ANSI_DIM}${propSuffix}${ANSI_RESET}` : ""
    }`;
  }
  return `${levelTag} [${cat}] ${msg}${propSuffix}`;
}

interface LoggingState {
  initialized: boolean;
  actor: string | null;
  defaultLevel: PetplayLogLevel;
  consoleFormat: ConsoleFormat;
  jsonlPath: string | null;
  redactionEnabled: boolean;
  redactionOptions: RedactOptions;
  overrides: Map<string, PetplayLogLevel>;
  jsonlFile: Deno.FsFile | null;
  jsonlFilePath: string | null;
}

const state: LoggingState = {
  initialized: false,
  actor: null,
  defaultLevel: "info",
  consoleFormat: "text",
  jsonlPath: null,
  redactionEnabled: true,
  redactionOptions: {},
  overrides: new Map(),
  jsonlFile: null,
  jsonlFilePath: null,
};

const textEncoder = new TextEncoder();

function closeJsonlFile(): void {
  if (state.jsonlFile) {
    try {
      state.jsonlFile.close();
    } catch {
      // Best effort on reconfigure.
    }
    state.jsonlFile = null;
    state.jsonlFilePath = null;
  }
}

function writeJsonlLine(path: string, line: string): void {
  try {
    if (state.jsonlFile == null || state.jsonlFilePath !== path) {
      closeJsonlFile();
      Deno.mkdirSync(dirname(path), { recursive: true });
      state.jsonlFile = Deno.openSync(path, { create: true, append: true, write: true });
      state.jsonlFilePath = path;
    }
    const bytes = textEncoder.encode(`${line}\n`);
    for (let written = 0; written < bytes.length;) {
      written += state.jsonlFile.writeSync(bytes.subarray(written));
    }
  } catch {
    // Never crash an actor or frame loop over a log file write error.
  }
}

function withDynamicPatternRedaction(formatter: TextFormatter): TextFormatter {
  if (!state.redactionEnabled) return formatter;
  let cachedVersion = -1;
  let wrapped: TextFormatter = formatter;
  return (record: LogRecord): string => {
    const version = getRedactionRegistryVersion();
    if (version !== cachedVersion) {
      cachedVersion = version;
      wrapped = redactByPattern(formatter, buildPetplayRedactionPatterns(state.redactionOptions));
    }
    return wrapped(record);
  };
}

function withFieldRedaction(sink: Sink): Sink {
  if (!state.redactionEnabled) return sink;
  return redactByField(sink, {
    fieldPatterns: PETPLAY_REDACT_FIELDS,
    action: (value: unknown) => (value == null ? value : "<redacted>"),
  });
}

function createConsoleSink(format: ConsoleFormat): Sink {
  if (format === "silent") return () => {};
  const useColor = format === "text" && shouldUseColor();
  const baseFormatter: TextFormatter = format === "jsonl"
    ? (record: LogRecord) => JSON.stringify(renderEntry(record, state.actor))
    : (record: LogRecord) => formatHumanLine(record, useColor);
  const formatter = withDynamicPatternRedaction(baseFormatter);
  return withFieldRedaction((record: LogRecord) => {
    const line = formatter(record);
    if (record.level === "error" || record.level === "fatal") {
      console.error(line);
    } else if (record.level === "warning") {
      console.warn(line);
    } else {
      console.log(line);
    }
  });
}

function createJsonlSink(path: string): Sink {
  const formatter = withDynamicPatternRedaction((record: LogRecord) =>
    JSON.stringify(renderEntry(record, state.actor))
  );
  return withFieldRedaction((record: LogRecord) => {
    writeJsonlLine(path, formatter(record));
  });
}

/**
 * A logger's lowest level. LogTape cannot tell a `notice` from an `info`, so a filter does; every
 * logger has one, since a logger without filters uses its parent's.
 */
function atLeast(level: PetplayLogLevel) {
  return {
    lowestLevel: level === "notice" ? "info" as const : level,
    filters: [level],
  };
}

const LEVEL_FILTERS = Object.fromEntries(
  LEVELS.map((level) => [
    level,
    (record: LogRecord) => comparePetplayLogLevel(levelOf(record), level) >= 0,
  ]),
) as Record<PetplayLogLevel, (record: LogRecord) => boolean>;

function applyConfiguration(): void {
  const sinks: Record<string, Sink> = {
    console: createConsoleSink(state.consoleFormat),
  };
  const activeSinks: string[] = [];
  if (state.consoleFormat !== "silent") activeSinks.push("console");
  if (state.jsonlPath) {
    sinks.jsonl = createJsonlSink(state.jsonlPath);
    activeSinks.push("jsonl");
  } else {
    closeJsonlFile();
  }

  const loggers: LoggerConfig<string, PetplayLogLevel>[] = [
    // Suppress LogTape's internal meta logger unless something goes wrong.
    {
      category: ["logtape", "meta"],
      ...atLeast("warning"),
      sinks: activeSinks,
    },
    {
      category: [],
      ...atLeast(state.defaultLevel),
      sinks: activeSinks,
    },
  ];

  // Emit per-category overrides sorted shallowest-first so child categories override parents.
  const entries = [...state.overrides.entries()]
    .map(([key, level]) => ({ category: key.split("."), level }))
    .sort((a, b) => a.category.length - b.category.length);

  for (const { category, level } of entries) {
    loggers.push({
      category,
      ...atLeast(level),
      sinks: activeSinks,
      parentSinks: "override",
    });
  }

  configureSync({
    reset: true,
    sinks,
    filters: LEVEL_FILTERS,
    loggers,
  });
}

function installGlobalControlHook(): void {
  const hook: LogControlHook = {
    setLevel: (category, level) => setLogLevel(category, level),
    resetLevels: () => resetLogLevels(),
    getConfig: () => getLogConfig(),
  };
  (globalThis as Record<string, unknown>)[CONTROL_HOOK_KEY] = hook;
}

/**
 * Initialize (or re-initialize) LogTape for the current isolate.
 * Safe to call repeatedly across hot reloads or actor restarts.
 */
export function initLogging(options: InitLoggingOptions = {}): LogConfigSnapshot {
  if (options.actor !== undefined) {
    state.actor = options.actor;
  }

  const rawFormat = options.consoleFormat ??
    (readEnv(LOG_FORMAT_ENV)?.toLowerCase() as ConsoleFormat | undefined);
  state.consoleFormat = rawFormat === "jsonl" || rawFormat === "silent" ? rawFormat : "text";

  const jsonlDisabled = readEnv(LOG_JSONL_ENABLED_ENV) === "0";
  if (options.jsonlPath !== undefined) {
    state.jsonlPath = jsonlDisabled ? null : options.jsonlPath;
  } else if (!state.initialized) {
    state.jsonlPath = jsonlDisabled ? null : (readEnv(LOG_JSONL_PATH_ENV) ?? null);
  }

  if (options.redaction !== undefined) {
    if (typeof options.redaction === "boolean") {
      state.redactionEnabled = options.redaction;
      state.redactionOptions = {};
    } else {
      state.redactionEnabled = true;
      state.redactionOptions = options.redaction;
    }
  } else if (!state.initialized) {
    state.redactionEnabled = readEnv(LOG_REDACT_ENV) !== "0";
    state.redactionOptions = {};
  }

  const parsed = parseLogSpec(options.spec ?? readEnv(LOG_SPEC_ENV));
  state.defaultLevel = options.defaultLevel ?? parsed.defaultLevel ?? "info";
  state.overrides.clear();
  for (const rule of parsed.rules) {
    state.overrides.set(rule.category.join("."), rule.level);
  }

  state.initialized = true;
  applyConfiguration();
  installGlobalControlHook();
  return getLogConfig();
}

/** Dynamically change the lowest log level for a category (or `""` / `"*"` for the root default). */
export function setLogLevel(
  category: string | readonly string[],
  levelInput: PetplayLogLevel | string,
): LogConfigSnapshot {
  if (!state.initialized) initLogging();
  const level = normalizeLogLevel(levelInput);
  if (!level) {
    throw new Error(
      `Invalid log level "${levelInput}" (expected trace, debug, info, notice, warning, error, or fatal)`,
    );
  }
  const cat = typeof category === "string" && (category.trim() === "" || category.trim() === "*")
    ? []
    : normalizeCategory(category);
  if (cat.length === 0) {
    state.defaultLevel = level;
  } else {
    state.overrides.set(cat.join("."), level);
  }
  applyConfiguration();
  return getLogConfig();
}

/** Reset runtime level overrides back to the `PETPLAY_LOG` env specification. */
export function resetLogLevels(): LogConfigSnapshot {
  return initLogging({
    actor: state.actor ?? undefined,
    jsonlPath: state.jsonlPath,
    consoleFormat: state.consoleFormat,
  });
}

/** Snapshot of the current isolate's logging configuration. */
export function getLogConfig(): LogConfigSnapshot {
  return {
    actor: state.actor,
    pid: Deno.pid,
    defaultLevel: state.defaultLevel,
    consoleFormat: state.consoleFormat,
    jsonlPath: state.jsonlPath,
    overrides: Object.fromEntries(state.overrides.entries()),
  };
}

/**
 * Get a LogTape logger under `["petplay", ...]`.
 * Lazily initializes LogTape with env defaults if `initLogging()` has not been called yet.
 */
export function getPetplayLogger(category: string | readonly string[]): Logger {
  if (!state.initialized) {
    initLogging();
  }
  const parts = normalizeCategory(category);
  if (parts[0] === "petplay" || parts[0] === "stageforge" || parts[0] === "irohworker") {
    return getLogger(parts);
  }
  return getLogger(["petplay", ...parts]);
}

/**
 * Logs at the `notice` level: occasional debug information that the HUD Messages mod shows in the
 * headset, such as a low frame rate. A few words, and rarely: it interrupts someone in VR.
 *
 * ```ts
 * logNotice(["webxr", "perf"], "Low frame rate: {fps} fps", { fps }, { kind: "error" });
 * ```
 *
 * The log hides people's names; for text with a name use `showHudMessage` (`hudMessages.ts`).
 */
export function logNotice(
  category: string | readonly string[],
  text: string,
  props: Record<string, unknown> = {},
  hud: HudMessageOptions = {},
): void {
  getPetplayLogger(category).info(text, { ...props, [NOTICE_KEY]: hud });
}

/** Parse relative durations (`30s`, `5m`, `2h`, `1d`) or ISO/epoch timestamps into epoch ms. */
export function parseSinceTimestamp(
  since: string | number | Date | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (since == null || since === "") return null;
  if (since instanceof Date) return Number.isNaN(since.getTime()) ? null : since.getTime();
  if (typeof since === "number") return Number.isFinite(since) ? since : null;
  const trimmed = since.trim();
  const rel = trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === "ms"
      ? 1
      : unit === "s"
      ? 1_000
      : unit === "m"
      ? 60_000
      : unit === "h"
      ? 3_600_000
      : 86_400_000;
    return nowMs - Math.round(amount * mult);
  }
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && /^\d+$/.test(trimmed)) return numeric;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

function normalizeFilterList(input: string | readonly string[] | undefined): string[] {
  if (!input) return [];
  const raw = Array.isArray(input) ? input : [input];
  return raw
    .flatMap((item) => String(item).split(","))
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

/**
 * Query structured entries from the shared JSONL log file (`current.jsonl`).
 * Reads only the trailing `maxBytes` (default 4 MiB) so queries stay fast on long VR sessions.
 */
export function queryJsonlLogs(options: LogQueryOptions = {}): LogQueryResult {
  const path = options.jsonlPath !== undefined
    ? options.jsonlPath
    : (state.jsonlPath ?? readEnv(LOG_JSONL_PATH_ENV) ?? null);
  if (!path) {
    return { path: null, exists: false, truncated: false, totalMatched: 0, count: 0, entries: [] };
  }

  let stat: Deno.FileInfo;
  try {
    stat = Deno.statSync(path);
  } catch {
    return { path, exists: false, truncated: false, totalMatched: 0, count: 0, entries: [] };
  }

  const maxBytes = Math.max(4096, options.maxBytes ?? 4 * 1024 * 1024);
  const limit = Math.min(2000, Math.max(1, options.limit ?? 100));
  const truncated = stat.size > maxBytes;

  let text = "";
  const file = Deno.openSync(path, { read: true });
  try {
    if (truncated) {
      file.seekSync(stat.size - maxBytes, Deno.SeekMode.Start);
    }
    const buf = new Uint8Array(Math.min(stat.size, maxBytes));
    let offset = 0;
    while (offset < buf.length) {
      const n = file.readSync(buf.subarray(offset));
      if (n === null || n === 0) break;
      offset += n;
    }
    text = new TextDecoder().decode(buf.subarray(0, offset));
  } finally {
    file.close();
  }

  const lines = text.split("\n");
  // If we seeked into the middle of the file, drop the partial first line.
  if (truncated && lines.length > 0) lines.shift();

  const categories = normalizeFilterList(options.category);
  const actors = normalizeFilterList(options.actor);
  const minLevel = options.minLevel ? normalizeLogLevel(options.minLevel) : null;
  const searchLower = options.search?.trim().toLowerCase() ?? "";
  const sinceMs = parseSinceTimestamp(options.since);

  const matched: JsonlLogEntry[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: JsonlLogEntry;
    try {
      entry = JSON.parse(line) as JsonlLogEntry;
    } catch {
      continue;
    }
    if (minLevel && comparePetplayLogLevel(entry.lvl, minLevel) < 0) continue;
    if (categories.length > 0) {
      const catLower = (entry.cat ?? "").toLowerCase();
      const catMatch = categories.some((prefix) =>
        catLower === prefix || catLower.startsWith(`${prefix}.`)
      );
      if (!catMatch) continue;
    }
    if (actors.length > 0) {
      const actorLower = (entry.actor ?? "").toLowerCase();
      if (!actors.includes(actorLower)) continue;
    }
    if (sinceMs != null) {
      const tsMs = Date.parse(entry.ts);
      if (!Number.isNaN(tsMs) && tsMs < sinceMs) continue;
    }
    if (searchLower) {
      const hay = `${entry.cat} ${entry.actor ?? ""} ${entry.msg} ${
        entry.props ? JSON.stringify(entry.props) : ""
      }`.toLowerCase();
      if (!hay.includes(searchLower)) continue;
    }
    matched.push(entry);
  }

  const sliced = matched.length > limit ? matched.slice(matched.length - limit) : matched;
  return {
    path,
    exists: true,
    truncated,
    totalMatched: matched.length,
    count: sliced.length,
    entries: sliced,
  };
}

/** Format a {@link JsonlLogEntry} back into a compact human-readable line. */
export function formatJsonlEntryText(entry: JsonlLogEntry): string {
  const time = entry.ts.slice(11, 23); // HH:MM:SS.mmm
  const lvl = LEVEL_SHORT[entry.lvl] ?? entry.lvl.toUpperCase();
  const actor = entry.actor ? `(${entry.actor}) ` : "";
  const props = entry.props && Object.keys(entry.props).length > 0
    ? ` ${
      Object.entries(entry.props)
        .map(([k, v]) => `${k}=${formatCompactPropValue(v)}`)
        .join(" ")
    }`
    : "";
  return `${time} ${lvl} [${entry.cat}] ${actor}${entry.msg}${props}`;
}
