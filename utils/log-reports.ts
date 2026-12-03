/**
 * Operator CLI for listing and pulling diagnostic reports from the PetPlay log collector server.
 *
 * Usage:
 *   deno task reports list [--limit=20] [--trigger=crash-auto] [--url=...]
 *   deno task reports pull <PP-XXXXXX> [--out=<dir>] [--url=...]
 *   deno task reports delete <PP-XXXXXX> [--url=...]
 *
 * Environment:
 *   PETPLAY_LOG_COLLECTOR_URL   (default: https://logs.petplay.fi)
 *   LOG_COLLECTOR_ADMIN_TOKEN   (required bearer token for admin endpoints)
 */
import { join } from "@std/path";
import { getLogCollectorUrl, type LogReportBundle } from "../classes/logReport.ts";
import type { StoredReportMeta } from "../classes/logCollectorStore.ts";

function flagValue(args: readonly string[], prefix: string): string | undefined {
  const hit = args.find((a) => a.startsWith(prefix));
  return hit != null ? hit.slice(prefix.length) : undefined;
}

const args = Deno.args;
const cmd = args[0];
const baseUrl = getLogCollectorUrl(flagValue(args, "--url="));
const token = flagValue(args, "--token=") ?? Deno.env.get("LOG_COLLECTOR_ADMIN_TOKEN")?.trim();

if (!cmd || cmd === "--help" || cmd === "-h") {
  console.log(`PetPlay log reports operator CLI

  deno task reports list [--limit=20] [--trigger=cli|ui|crash-auto|crash-prompt] [--url=URL]
  deno task reports pull <PP-XXXXXX> [--out=DIR] [--url=URL]
  deno task reports delete <PP-XXXXXX> [--url=URL]

Env: PETPLAY_LOG_COLLECTOR_URL, LOG_COLLECTOR_ADMIN_TOKEN`);
  Deno.exit(0);
}

if (!token) {
  console.error("Missing LOG_COLLECTOR_ADMIN_TOKEN (or --token=...).");
  Deno.exit(1);
}

const headers = { authorization: `Bearer ${token}` };

if (cmd === "list") {
  const limit = flagValue(args, "--limit=");
  const trigger = flagValue(args, "--trigger=");
  const qs = new URLSearchParams();
  if (limit) qs.set("limit", limit);
  if (trigger) qs.set("trigger", trigger);
  const url = `${baseUrl}/v1/reports${qs.size ? `?${qs}` : ""}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${await res.text()}`);
    Deno.exit(1);
  }
  const data = await res.json() as { reports: StoredReportMeta[] };
  if (data.reports.length === 0) {
    console.log("No reports.");
    Deno.exit(0);
  }
  for (const r of data.reports) {
    const kb = Math.max(1, Math.round(r.bytesCompressed / 1024));
    const extra = [r.crashSummary, r.note].filter(Boolean).join(" — ");
    console.log(
      `${r.id}  ${r.receivedAt.slice(0, 19)}Z  ${r.trigger.padEnd(12)}  ${r.version}  ${r.os}/${r.arch}  ${kb}KiB${
        extra ? `  ${extra}` : ""
      }`,
    );
  }
  Deno.exit(0);
}

if (cmd === "pull") {
  const id = args[1]?.toUpperCase();
  if (!id) {
    console.error("Usage: deno task reports pull <PP-XXXXXX> [--out=DIR]");
    Deno.exit(1);
  }
  const res = await fetch(`${baseUrl}/v1/reports/${encodeURIComponent(id)}`, { headers });
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${await res.text()}`);
    Deno.exit(1);
  }
  const bundle = await res.json() as LogReportBundle;
  const outDir = flagValue(args, "--out=") ?? join("_scratch", "reports", id);
  Deno.mkdirSync(outDir, { recursive: true });
  Deno.writeTextFileSync(join(outDir, "manifest.json"), JSON.stringify(bundle.manifest, null, 2));
  if (bundle.settings) {
    Deno.writeTextFileSync(join(outDir, "settings.json"), JSON.stringify(bundle.settings, null, 2));
  }
  for (const file of bundle.files) {
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    Deno.writeTextFileSync(join(outDir, safeName), file.content);
  }
  console.log(`Pulled ${id} into ${outDir}/ (${bundle.files.length} log file(s))`);
  Deno.exit(0);
}

if (cmd === "delete") {
  const id = args[1]?.toUpperCase();
  if (!id) {
    console.error("Usage: deno task reports delete <PP-XXXXXX>");
    Deno.exit(1);
  }
  const res = await fetch(`${baseUrl}/v1/reports/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers,
  });
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${await res.text()}`);
    Deno.exit(1);
  }
  console.log(`Deleted ${id}.`);
  Deno.exit(0);
}

console.error(`Unknown command: ${cmd}`);
Deno.exit(1);
