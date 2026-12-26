/**
 * Built-in issue / log collector for PetPlay.
 *
 * Packages recent run logs (`current.log` + `current.jsonl`, plus optionally an archived crash
 * run), build/platform metadata, redacted settings, and (when running) a live `/health/actors`
 * snapshot into a gzipped JSON bundle. Uploading ALWAYS requires explicit user action (pressing
 * Share Logs in Settings, running `petplay --share-logs`, confirming a post-crash prompt, or
 * explicitly enabling the opt-in `autoShareCrashReports` setting).
 */
import { join } from "@std/path";
import { configDir, logsDir, stateDir } from "./appPaths.ts";
import { getBuildInfo } from "./buildInfo.ts";
import { defaultVrcTrustPath } from "./peerIdentity.ts";
import { SETTINGS_FILENAME } from "./settings.ts";
import { getAgentReplBaseUrl } from "./utils.ts";
import {
  collectIdentityNames,
  type RedactOptions,
  redactStructured,
  redactText,
} from "./logRedaction.ts";
import {
  type CrashSummary,
  DEFAULT_LOG_COLLECTOR_URL,
  gunzipJson,
  gzipJson,
  LOG_COLLECTOR_URL_ENV,
  LOG_REPORT_SCHEMA_VERSION,
  type LogReportBundle,
  type LogReportFile,
  type LogReportManifest,
  type LogReportTrigger,
  type LogReportUploadResult,
  type PendingCrashRecord,
} from "./logReportSchema.ts";

export {
  type CrashSummary,
  DEFAULT_LOG_COLLECTOR_URL,
  gunzipJson,
  gzipJson,
  LOG_COLLECTOR_URL_ENV,
  LOG_REPORT_SCHEMA_VERSION,
  type LogReportBundle,
  type LogReportFile,
  type LogReportManifest,
  type LogReportTrigger,
  type LogReportUploadResult,
  type PendingCrashRecord,
};

/** Maximum bytes read per log file (keeps header + tail if larger). */
export const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;
/** Header bytes preserved from the start of a truncated log file. */
const TRUNCATE_HEADER_BYTES = 32 * 1024;
/** Maximum total uncompressed file bytes across the bundle (headroom under server's 20 MiB cap). */
export const MAX_REPORT_BUNDLE_BYTES = 14 * 1024 * 1024;

export const PENDING_CRASH_FILENAME = "pending-crash.json";

export function getLogCollectorUrl(override?: string | null): string {
  const raw = override?.trim() || Deno.env.get(LOG_COLLECTOR_URL_ENV)?.trim() ||
    DEFAULT_LOG_COLLECTOR_URL;
  return raw.replace(/\/+$/, "");
}

export type { RedactOptions };

/**
 * Scrubs local home paths, OS/VRChat usernames, machine names, VRChat user/world/instance IDs, public peer IPs,
 * and credential-like values from log text before sharing.
 * Preserves PetPlay diagnostics (e.g. `capture restore token present`).
 */
export function redactLogText(text: string, options: RedactOptions = {}): string {
  return redactText(text, options);
}

/** Returns a deep-cloned, redacted copy of settings suitable for a diagnostic bundle. */
export function redactSettings(
  raw: Record<string, unknown>,
  options: RedactOptions = {},
): Record<string, unknown> {
  const out = redactStructured(raw, { ...options, scrubIdentityKeys: false }) as Record<
    string,
    unknown
  >;
  // Keyed by the names of people and machines.
  const volumes = out.sharedSoundVolumes;
  if (volumes && typeof volumes === "object") {
    out.sharedSoundVolumes = Object.fromEntries(
      Object.values(volumes).map((volume, i) => [`<redacted:${i + 1}>`, volume]),
    );
  }
  return out;
}

/** Recursively scrubs secrets, user/peer identities, and local paths from `/health/actors` snapshots. */
export function redactLiveHealth(
  value: unknown,
  options: RedactOptions = {},
): unknown {
  return redactStructured(value, { ...options, scrubIdentityKeys: true });
}

/**
 * Reads a log file up to `maxBytes`. If larger, preserves the first 32 KiB (system/env header)
 * and the trailing bytes (recent activity / crash) with a clear truncation marker in between.
 */
export function readLogFileSmart(
  path: string,
  name: string,
  maxBytes: number = MAX_LOG_FILE_BYTES,
  redact: RedactOptions = {},
): LogReportFile | null {
  let stat: Deno.FileInfo;
  try {
    stat = Deno.statSync(path);
    if (!stat.isFile) return null;
  } catch {
    return null;
  }

  const originalBytes = stat.size;
  if (originalBytes === 0) {
    return { name, content: "", truncated: false, originalBytes: 0 };
  }

  const decoder = new TextDecoder();
  if (originalBytes <= maxBytes) {
    try {
      const raw = Deno.readTextFileSync(path);
      return {
        name,
        content: redactLogText(raw, redact),
        truncated: false,
        originalBytes,
      };
    } catch {
      return null;
    }
  }

  const headerBudget = Math.min(TRUNCATE_HEADER_BYTES, Math.floor(maxBytes / 4));
  const tailBudget = Math.max(4096, maxBytes - headerBudget);
  const file = Deno.openSync(path, { read: true });
  try {
    const headBuf = new Uint8Array(headerBudget);
    const headRead = readFully(file, headBuf);
    const tailOffset = Math.max(headRead, originalBytes - tailBudget);
    file.seekSync(tailOffset, Deno.SeekMode.Start);
    const tailBuf = new Uint8Array(originalBytes - tailOffset);
    const tailRead = readFully(file, tailBuf);

    const headText = decoder.decode(headBuf.subarray(0, headRead));
    let tailText = decoder.decode(tailBuf.subarray(0, tailRead));
    const firstNewline = tailText.indexOf("\n");
    if (firstNewline !== -1 && firstNewline < 4096) {
      tailText = tailText.slice(firstNewline + 1);
    }
    const skipped = Math.max(0, tailOffset - headRead);
    const combined = `${headText}\n... [truncated ${skipped} bytes] ...\n${tailText}`;
    return {
      name,
      content: redactLogText(combined, redact),
      truncated: true,
      originalBytes,
    };
  } catch {
    return null;
  } finally {
    file.close();
  }
}

function readFully(file: Deno.FsFile, buf: Uint8Array): number {
  let offset = 0;
  while (offset < buf.length) {
    const n = file.readSync(buf.subarray(offset));
    if (n === null || n === 0) break;
    offset += n;
  }
  return offset;
}

export type BuildBundleOptions = {
  trigger: LogReportTrigger;
  note?: string;
  crash?: CrashSummary;
  /** Override logs directory (defaults to `logsDir()`). */
  directory?: string;
  /** Explicit log file paths to include instead of auto-discovering `current.{log,jsonl}`. */
  logPaths?: string[];
  /**
   * Also include recent archived `petplay-*.log` / `.jsonl` runs.
   * `true` includes up to 3 most recent archived runs; a number specifies the exact max count.
   */
  includePrevious?: boolean | number;
  /** Try querying local agentRepl `/health/actors` (default: false). */
  includeLiveHealth?: boolean;
  /** Include redacted `settings.json` (default: true). */
  includeSettings?: boolean;
  maxBytesPerFile?: number;
  redact?: RedactOptions;
};

/** Default number of archived previous runs included when `includePrevious: true`. */
const DEFAULT_PREVIOUS_RUNS = 3;

function findRecentArchived(
  directory: string,
  suffix: ".log" | ".jsonl",
  count: number,
): string[] {
  if (count <= 0) return [];
  try {
    const names = [...Deno.readDirSync(directory)]
      .filter((e) => e.isFile && e.name.startsWith("petplay-") && e.name.endsWith(suffix))
      .map((e) => e.name)
      .sort();
    // Newest first so the bundle size budget always favors the most recent runs.
    return names.slice(-count).reverse().map((name) => join(directory, name));
  } catch {
    return [];
  }
}

async function fetchLiveHealth(): Promise<unknown | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(`${getAgentReplBaseUrl()}/health/actors`, {
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** A JSON object from disk, or undefined: a missing or unreadable file is fine. */
function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(path));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // Missing or unreadable.
  }
  return undefined;
}

function loadSettingsFile(): Record<string, unknown> | undefined {
  return readJsonObject(
    Deno.env.get("PETPLAY_SETTINGS_PATH") || join(configDir(), SETTINGS_FILENAME),
  );
}

function basenameOf(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

/** Collects and redacts logs, metadata, and optional live health into a {@link LogReportBundle}. */
export async function buildLogReportBundle(
  options: BuildBundleOptions,
): Promise<LogReportBundle> {
  const dir = options.directory ?? logsDir();
  const maxBytes = options.maxBytesPerFile ?? MAX_LOG_FILE_BYTES;

  // Names of people and machines come first, to scrub them from the log files too: those here now
  // (live health), and those met before (the trust store, the volume settings).
  const rawLiveHealth = options.includeLiveHealth ? await fetchLiveHealth() : undefined;
  const discoveredNames = new Set<string>(options.redact?.extraNames ?? []);
  const rawSettings = loadSettingsFile();
  collectIdentityNames(rawLiveHealth, discoveredNames);
  collectIdentityNames(readJsonObject(defaultVrcTrustPath()), discoveredNames);
  for (const name of Object.keys(rawSettings?.sharedSoundVolumes ?? {})) discoveredNames.add(name);
  const redact: RedactOptions = {
    ...options.redact,
    ...(discoveredNames.size > 0 ? { extraNames: [...discoveredNames] } : {}),
  };
  const liveHealth = rawLiveHealth !== undefined
    ? redactLiveHealth(rawLiveHealth, redact)
    : undefined;

  const previousCount = typeof options.includePrevious === "number"
    ? Math.max(0, Math.floor(options.includePrevious))
    : options.includePrevious
    ? DEFAULT_PREVIOUS_RUNS
    : 0;

  const candidatePaths: string[] = [];
  if (options.logPaths && options.logPaths.length > 0) {
    candidatePaths.push(...options.logPaths);
  } else {
    candidatePaths.push(join(dir, "current.log"), join(dir, "current.jsonl"));
    if (previousCount > 0) {
      const prevLogs = findRecentArchived(dir, ".log", previousCount);
      const prevJsonls = findRecentArchived(dir, ".jsonl", previousCount);
      for (let i = 0; i < Math.max(prevLogs.length, prevJsonls.length); i++) {
        if (prevLogs[i]) candidatePaths.push(prevLogs[i]!);
        if (prevJsonls[i]) candidatePaths.push(prevJsonls[i]!);
      }
    }
  }

  const seen = new Set<string>();
  const files: LogReportFile[] = [];
  let totalFileBytes = 0;
  for (const path of candidatePaths) {
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const remaining = MAX_REPORT_BUNDLE_BYTES - totalFileBytes;
    if (remaining < 16 * 1024 && files.length > 0) break;
    const entry = readLogFileSmart(path, basenameOf(path), Math.min(maxBytes, remaining), redact);
    if (entry) {
      files.push(entry);
      totalFileBytes += entry.content.length;
    }
  }

  // Fallback: if neither current.log nor current.jsonl existed, grab the newest archived log.
  if (files.length === 0 && !options.logPaths) {
    for (
      const p of [
        ...findRecentArchived(dir, ".log", 1),
        ...findRecentArchived(dir, ".jsonl", 1),
      ]
    ) {
      const entry = readLogFileSmart(p, basenameOf(p), maxBytes, redact);
      if (entry) files.push(entry);
    }
  }

  const settings = options.includeSettings === false || !rawSettings
    ? undefined
    : redactSettings(rawSettings, redact);

  const manifest: LogReportManifest = {
    schemaVersion: LOG_REPORT_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    trigger: options.trigger,
    ...(options.note?.trim() ? { note: options.note.trim().slice(0, 1000) } : {}),
    build: getBuildInfo(),
    platform: {
      os: Deno.build.os,
      arch: Deno.build.arch,
      osRelease: Deno.osRelease(),
      deno: Deno.version.deno,
    },
    ...(options.crash ? { crash: options.crash } : {}),
    ...(liveHealth !== undefined ? { liveHealth } : {}),
  };

  return {
    manifest,
    ...(settings ? { settings } : {}),
    files,
  };
}

export async function writeLogReportFile(
  bundle: LogReportBundle,
  outPath: string,
): Promise<{ path: string; bytes: number }> {
  const data = outPath.endsWith(".gz")
    ? await gzipJson(bundle)
    : new TextEncoder().encode(JSON.stringify(bundle, null, 2));
  await Deno.writeFile(outPath, data);
  return { path: outPath, bytes: data.byteLength };
}

export type UploadLogReportOptions = {
  collectorUrl?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

/** Compresses and uploads a {@link LogReportBundle} to the PetPlay log collector server. */
export async function uploadLogReport(
  bundle: LogReportBundle,
  options: UploadLogReportOptions = {},
): Promise<LogReportUploadResult> {
  const baseUrl = getLogCollectorUrl(options.collectorUrl);
  const compressed = await gzipJson(bundle);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
  const doFetch = options.fetchImpl ?? fetch;

  try {
    const response = await doFetch(`${baseUrl}/v1/reports`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "x-petplay-version": bundle.manifest.build.version,
      },
      body: compressed,
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      let detail = text.trim();
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed.error) detail = parsed.error;
      } catch {
        // Keep raw body.
      }
      throw new Error(`Upload failed (HTTP ${response.status}): ${detail || response.statusText}`);
    }
    const parsed = JSON.parse(text) as { id?: string; expiresAt?: string; url?: string };
    if (!parsed.id || !parsed.expiresAt) {
      throw new Error("Log collector returned an invalid response");
    }
    return {
      id: parsed.id,
      expiresAt: parsed.expiresAt,
      ...(parsed.url ? { url: parsed.url } : {}),
      bytesSent: compressed.byteLength,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function pendingCrashPath(dir: string = stateDir()): string {
  return join(dir, PENDING_CRASH_FILENAME);
}

export function recordPendingCrash(
  record: PendingCrashRecord,
  dir: string = stateDir(),
): void {
  try {
    Deno.mkdirSync(dir, { recursive: true });
    Deno.writeTextFileSync(pendingCrashPath(dir), JSON.stringify(record, null, 2));
  } catch {
    // Best effort; never fail exit handling over a crash marker.
  }
}

export function readPendingCrash(dir: string = stateDir()): PendingCrashRecord | null {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(pendingCrashPath(dir))) as PendingCrashRecord;
    if (!parsed || typeof parsed.occurredAt !== "string" || typeof parsed.logPath !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * The last crash if the user was not told about it yet; from then on they were. The record stays
 * for Settings, where its logs can be shared.
 */
export function takeUnannouncedCrash(dir: string = stateDir()): PendingCrashRecord | null {
  const crash = readPendingCrash(dir);
  if (!crash || crash.announced) return null;
  recordPendingCrash({ ...crash, announced: true }, dir);
  return crash;
}

export function clearPendingCrash(dir: string = stateDir()): void {
  try {
    Deno.removeSync(pendingCrashPath(dir));
  } catch {
    // Already gone.
  }
}
