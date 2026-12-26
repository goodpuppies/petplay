/**
 * Pure, dependency-free schema types and gzip helpers shared between the PetPlay client
 * (`classes/logReport.ts`) and the standalone log collector server (`petplay/logCollectorServer.ts`).
 *
 * Keeping this module free of npm/JSR/React imports allows `petplay/logCollectorServer.ts` to run
 * directly with `deno run --no-config` on a server without installing PetPlay's desktop/VR deps.
 */

export const LOG_REPORT_SCHEMA_VERSION = 1;
export const DEFAULT_LOG_COLLECTOR_URL = "https://logs.petplay.fi";
export const LOG_COLLECTOR_URL_ENV = "PETPLAY_LOG_COLLECTOR_URL";

export type LogReportTrigger = "cli" | "ui" | "crash-auto" | "crash-prompt";

export type LogReportBuildInfo = {
  version: string;
  commit: string | null;
  built: string | null;
  mode: string;
  channel?: string | null;
  target?: string;
  deno?: string;
};

export type CrashSummary = {
  occurredAt: string;
  exitCode: number | null;
  signal: string | null;
  frameCpuGuard?: boolean;
  summary: string;
  logFile?: string;
};

export type PendingCrashRecord = CrashSummary & {
  logPath: string;
  jsonlPath?: string | null;
  /** The user was told; it stays only so its logs can be shared. */
  announced?: boolean;
};

export type LogReportFile = {
  name: string;
  content: string;
  truncated: boolean;
  originalBytes: number;
};

export type LogReportManifest = {
  schemaVersion: typeof LOG_REPORT_SCHEMA_VERSION;
  createdAt: string;
  trigger: LogReportTrigger;
  note?: string;
  build: LogReportBuildInfo;
  platform: {
    os: string;
    arch: string;
    osRelease: string;
    deno: string;
  };
  crash?: CrashSummary;
  liveHealth?: unknown;
};

export type LogReportBundle = {
  manifest: LogReportManifest;
  settings?: Record<string, unknown>;
  files: LogReportFile[];
};

export type LogReportUploadResult = {
  id: string;
  expiresAt: string;
  url?: string;
  bytesSent: number;
};

export async function gzipJson(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
  const json = JSON.stringify(value);
  const input = new TextEncoder().encode(json);
  const stream = new Blob([input]).stream().pipeThrough(new CompressionStream("gzip"));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

export async function gunzipJson<T = unknown>(bytes: Uint8Array): Promise<T> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
  const text = await new Response(stream).text();
  return JSON.parse(text) as T;
}
