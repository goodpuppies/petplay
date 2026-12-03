/**
 * Standalone PetPlay log collector server (e.g. `https://logs.petplay.fi` on ldeploy).
 *
 * Accepts gzipped diagnostic bundles from `petplay --share-logs`, Settings → Share Logs, and
 * opt-in crash reports. Reports are private by default: `POST /v1/reports` is write-only and
 * returns a short ID (`PP-XXXXXX`), while `GET /v1/reports` and `GET /v1/reports/:id` require
 * `Authorization: Bearer <LOG_COLLECTOR_ADMIN_TOKEN>`.
 *
 * Environment variables:
 * - `PORT` (set by ldeploy, binds 127.0.0.1; defaults to 8090 on 0.0.0.0 when unset)
 * - `LOG_COLLECTOR_HOST` (override bind address)
 * - `LOG_COLLECTOR_DIR` (storage directory, default `./data/log-reports`)
 * - `LOG_COLLECTOR_ADMIN_TOKEN` (bearer token for admin read/list/delete endpoints)
 * - `LOG_COLLECTOR_RETENTION_DAYS` (auto-expiry days, default 30)
 */
import {
  createLogCollectorHandler,
  sweepExpiredReports,
} from "../classes/logCollectorStore.ts";

const port = Number(Deno.env.get("PORT") ?? 8090);
const hostname = Deno.env.get("LOG_COLLECTOR_HOST") ??
  (Deno.env.get("PORT") ? "127.0.0.1" : "0.0.0.0");
const storageDir = Deno.env.get("LOG_COLLECTOR_DIR") ?? "./data/log-reports";
const adminToken = Deno.env.get("LOG_COLLECTOR_ADMIN_TOKEN") ?? null;
const retentionDays = Number(Deno.env.get("LOG_COLLECTOR_RETENTION_DAYS") ?? 30);

const handle = createLogCollectorHandler({
  storageDir,
  adminToken,
  retentionDays: Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 30,
});

// Sweep expired reports on boot and every hour.
const initialSwept = sweepExpiredReports(storageDir);
if (initialSwept > 0) {
  console.log(`[log-collector] swept ${initialSwept} expired report(s) on startup`);
}
const sweepTimer = setInterval(() => {
  const removed = sweepExpiredReports(storageDir);
  if (removed > 0) {
    console.log(`[log-collector] swept ${removed} expired report(s)`);
  }
}, 60 * 60_000);
Deno.unrefTimer(sweepTimer);

console.log(
  `[log-collector] listening on http://${hostname}:${port} (dir=${storageDir}, retention=${retentionDays}d, admin=${
    adminToken ? "enabled" : "disabled"
  })`,
);

Deno.serve({ hostname, port }, (request, info) => handle(request, info));
