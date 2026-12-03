/**
 * Storage, validation, rate limiting, and HTTP handler for the PetPlay log collector server.
 *
 * Kept separate from `petplay/logCollectorServer.ts` so the entire request/storage lifecycle can
 * be unit-tested in-process without binding sockets.
 */
import {
  gunzipJson,
  gzipJson,
  LOG_REPORT_SCHEMA_VERSION,
  type LogReportBundle,
  type LogReportTrigger,
} from "./logReportSchema.ts";

function joinPath(dir: string, file: string): string {
  return dir.endsWith("/") || dir.endsWith("\\") ? `${dir}${file}` : `${dir}/${file}`;
}

const ID_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const ID_PATTERN = /^PP-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;

export type StoredReportMeta = {
  id: string;
  receivedAt: string;
  expiresAt: string;
  bytesCompressed: number;
  trigger: LogReportTrigger;
  version: string;
  commit: string | null;
  os: string;
  arch: string;
  fileCount: number;
  note?: string;
  crashSummary?: string;
};

export type LogCollectorOptions = {
  storageDir: string;
  adminToken?: string | null;
  retentionDays?: number;
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
};

export function generateReportId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let suffix = "";
  for (let i = 0; i < 6; i++) {
    suffix += ID_ALPHABET[bytes[i]! % ID_ALPHABET.length];
  }
  return `PP-${suffix}`;
}

export function isValidReportId(id: string): boolean {
  return ID_PATTERN.test(id);
}

function timingSafeEqualString(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i]! ^ bb[i]!;
  }
  return diff === 0;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function validateBundle(raw: unknown): { ok: true; bundle: LogReportBundle } | {
  ok: false;
  error: string;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Expected JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  const manifest = obj.manifest as Record<string, unknown> | undefined;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, error: "Missing manifest" };
  }
  if (manifest.schemaVersion !== LOG_REPORT_SCHEMA_VERSION) {
    return { ok: false, error: `Unsupported schemaVersion: ${String(manifest.schemaVersion)}` };
  }
  const trigger = manifest.trigger;
  if (
    trigger !== "cli" && trigger !== "ui" && trigger !== "crash-auto" &&
    trigger !== "crash-prompt"
  ) {
    return { ok: false, error: "Invalid trigger" };
  }
  if (!manifest.build || typeof manifest.build !== "object") {
    return { ok: false, error: "Missing manifest.build" };
  }
  if (!manifest.platform || typeof manifest.platform !== "object") {
    return { ok: false, error: "Missing manifest.platform" };
  }
  if (!Array.isArray(obj.files)) {
    return { ok: false, error: "Missing files array" };
  }
  return { ok: true, bundle: obj as unknown as LogReportBundle };
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: number; error: string }> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, status: 413, error: `Payload exceeds ${maxBytes} bytes` };
  }
  const body = request.body;
  if (!body) return { ok: false, status: 400, error: "Empty request body" };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, error: `Payload exceeds ${maxBytes} bytes` };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

async function gunzipWithLimit(bytes: Uint8Array, maxBytes: number): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Decompressed payload exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(out);
}

/** Deletes expired reports from `storageDir` and returns how many were removed. */
export function sweepExpiredReports(
  storageDir: string,
  nowMs: number = Date.now(),
): number {
  let removed = 0;
  try {
    for (const entry of Deno.readDirSync(storageDir)) {
      if (!entry.isFile || !entry.name.endsWith(".meta.json")) continue;
      const metaPath = joinPath(storageDir, entry.name);
      try {
        const meta = JSON.parse(Deno.readTextFileSync(metaPath)) as StoredReportMeta;
        const exp = Date.parse(meta.expiresAt);
        if (!Number.isNaN(exp) && exp <= nowMs) {
          Deno.removeSync(metaPath);
          try {
            Deno.removeSync(joinPath(storageDir, `${meta.id}.json.gz`));
          } catch {
            // Already missing.
          }
          removed++;
        }
      } catch {
        // Ignore unreadable metadata file.
      }
    }
  } catch {
    // Storage directory does not exist yet.
  }
  return removed;
}

export function listStoredReports(
  storageDir: string,
  options: { limit?: number; trigger?: string } = {},
): StoredReportMeta[] {
  const items: StoredReportMeta[] = [];
  try {
    for (const entry of Deno.readDirSync(storageDir)) {
      if (!entry.isFile || !entry.name.endsWith(".meta.json")) continue;
      try {
        const meta = JSON.parse(
          Deno.readTextFileSync(joinPath(storageDir, entry.name)),
        ) as StoredReportMeta;
        if (options.trigger && meta.trigger !== options.trigger) continue;
        items.push(meta);
      } catch {
        // Skip corrupt metadata.
      }
    }
  } catch {
    return [];
  }
  items.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  const limit = Math.min(500, Math.max(1, options.limit ?? 50));
  return items.slice(0, limit);
}

export function createLogCollectorHandler(options: LogCollectorOptions) {
  const storageDir = options.storageDir;
  const adminToken = options.adminToken?.trim() || null;
  const retentionDays = Math.max(1, options.retentionDays ?? 30);
  const maxCompressedBytes = options.maxCompressedBytes ?? 10 * 1024 * 1024;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? 20 * 1024 * 1024;
  const rateLimitMax = options.rateLimitMax ?? 10;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 10 * 60_000;
  const now = options.now ?? Date.now;

  Deno.mkdirSync(storageDir, { recursive: true });

  const ipHits = new Map<string, number[]>();

  function checkRateLimit(ip: string): boolean {
    const t = now();
    const cutoff = t - rateLimitWindowMs;
    const prev = (ipHits.get(ip) ?? []).filter((ts) => ts > cutoff);
    if (prev.length >= rateLimitMax) {
      ipHits.set(ip, prev);
      return false;
    }
    prev.push(t);
    ipHits.set(ip, prev);
    return true;
  }

  function clientIp(request: Request, remoteAddr?: string): string {
    const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
    const realIp = request.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
    return remoteAddr ?? "unknown";
  }

  function checkAdmin(request: Request): Response | null {
    if (!adminToken) {
      return jsonResponse({ error: "Admin read API is disabled (no token configured)" }, 503);
    }
    const auth = request.headers.get("authorization") ?? "";
    const prefix = "Bearer ";
    if (!auth.startsWith(prefix)) {
      return jsonResponse({ error: "Missing Bearer token" }, 401);
    }
    const token = auth.slice(prefix.length).trim();
    if (!timingSafeEqualString(token, adminToken)) {
      return jsonResponse({ error: "Invalid token" }, 403);
    }
    return null;
  }

  return async function handle(
    request: Request,
    info?: { remoteAddr?: { hostname?: string } },
  ): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "GET" && path === "/health") {
      const count = listStoredReports(storageDir, { limit: 500 }).length;
      return jsonResponse({ ok: true, reports: count, retentionDays });
    }

    if (request.method === "POST" && path === "/v1/reports") {
      const ip = clientIp(request, info?.remoteAddr?.hostname);
      if (!checkRateLimit(ip)) {
        return jsonResponse({ error: "Rate limit exceeded; please try again later" }, 429);
      }

      const bodyResult = await readBodyWithLimit(request, maxCompressedBytes);
      if (!bodyResult.ok) {
        return jsonResponse({ error: bodyResult.error }, bodyResult.status);
      }

      const encoding = (request.headers.get("content-encoding") ?? "").toLowerCase().trim();
      let parsed: unknown;
      let storedCompressed: Uint8Array;
      try {
        if (encoding === "gzip") {
          const text = await gunzipWithLimit(bodyResult.bytes, maxUncompressedBytes);
          parsed = JSON.parse(text);
          storedCompressed = bodyResult.bytes;
        } else if (encoding === "" || encoding === "identity") {
          if (bodyResult.bytes.byteLength > maxUncompressedBytes) {
            return jsonResponse({ error: "Payload too large" }, 413);
          }
          parsed = JSON.parse(new TextDecoder().decode(bodyResult.bytes));
          storedCompressed = await gzipJson(parsed);
        } else {
          return jsonResponse({ error: `Unsupported Content-Encoding: ${encoding}` }, 415);
        }
      } catch (error) {
        return jsonResponse(
          { error: `Invalid report payload: ${error instanceof Error ? error.message : String(error)}` },
          400,
        );
      }

      const validated = validateBundle(parsed);
      if (!validated.ok) {
        return jsonResponse({ error: validated.error }, 400);
      }
      const bundle = validated.bundle;

      let id = generateReportId();
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          Deno.statSync(joinPath(storageDir, `${id}.meta.json`));
          id = generateReportId();
        } catch {
          break;
        }
      }

      const receivedMs = now();
      const receivedAt = new Date(receivedMs).toISOString();
      const expiresAt = new Date(receivedMs + retentionDays * 86_400_000).toISOString();
      const meta: StoredReportMeta = {
        id,
        receivedAt,
        expiresAt,
        bytesCompressed: storedCompressed.byteLength,
        trigger: bundle.manifest.trigger,
        version: bundle.manifest.build.version ?? "unknown",
        commit: bundle.manifest.build.commit ?? null,
        os: bundle.manifest.platform.os ?? "unknown",
        arch: bundle.manifest.platform.arch ?? "unknown",
        fileCount: bundle.files.length,
        ...(bundle.manifest.note ? { note: bundle.manifest.note } : {}),
        ...(bundle.manifest.crash?.summary ? { crashSummary: bundle.manifest.crash.summary } : {}),
      };

      await Deno.writeFile(joinPath(storageDir, `${id}.json.gz`), storedCompressed);
      await Deno.writeTextFile(joinPath(storageDir, `${id}.meta.json`), JSON.stringify(meta, null, 2));

      return jsonResponse({ id, expiresAt }, 201);
    }

    if (request.method === "GET" && path === "/v1/reports") {
      const denied = checkAdmin(request);
      if (denied) return denied;
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const trigger = url.searchParams.get("trigger") ?? undefined;
      const reports = listStoredReports(storageDir, {
        limit: Number.isFinite(limit) ? limit : 50,
        trigger,
      });
      return jsonResponse({ count: reports.length, reports });
    }

    const reportMatch = path.match(/^\/v1\/reports\/([^/]+)$/);
    if (reportMatch) {
      const denied = checkAdmin(request);
      if (denied) return denied;
      const id = decodeURIComponent(reportMatch[1]!).toUpperCase();
      if (!isValidReportId(id)) {
        return jsonResponse({ error: "Invalid report id" }, 400);
      }
      const gzPath = joinPath(storageDir, `${id}.json.gz`);
      const metaPath = joinPath(storageDir, `${id}.meta.json`);

      if (request.method === "GET") {
        try {
          const compressed = await Deno.readFile(gzPath);
          if (url.searchParams.get("raw") === "1") {
            return new Response(compressed, {
              status: 200,
              headers: {
                "content-type": "application/gzip",
                "content-disposition": `attachment; filename="${id}.json.gz"`,
              },
            });
          }
          const bundle = await gunzipJson<LogReportBundle>(compressed);
          return jsonResponse(bundle);
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) {
            return jsonResponse({ error: "Report not found" }, 404);
          }
          return jsonResponse({ error: "Failed to read report" }, 500);
        }
      }

      if (request.method === "DELETE") {
        let existed = false;
        for (const p of [gzPath, metaPath]) {
          try {
            await Deno.remove(p);
            existed = true;
          } catch {
            // Missing.
          }
        }
        if (!existed) return jsonResponse({ error: "Report not found" }, 404);
        return jsonResponse({ deleted: id });
      }
    }

    return jsonResponse({ error: "Not found" }, 404);
  };
}
