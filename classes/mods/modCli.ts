/**
 * CLI handlers for `--add-mod`, `--remove-mod`, and `--list-mods` (`classes/cli.ts`).
 *
 * Registers external mod folders in `settings.extraModPaths` so users don't need to copy files
 * into `~/.config/petplay/mods/` or run a background service. If PetPlay is already running with
 * its control plane active, also notifies `modManager` immediately.
 */
import { basename } from "@std/path";
import { getSetting, loadSettings, setSetting } from "../settings.ts";
import { getAgentReplBaseUrl } from "../utils.ts";
import { listMods, readModFolder, rescanMods, resolveModFolder } from "./catalog.ts";

function flagValue(args: readonly string[], name: string): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === name) {
      const next = args[i + 1];
      return next != null && !next.startsWith("--") ? next : "";
    }
    if (arg.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1);
    }
  }
  return null;
}

async function notifyRunningModManager(
  type: "LOADMOD" | "UNLOADMOD",
  payload: Record<string, unknown>,
): Promise<boolean> {
  const base = getAgentReplBaseUrl();
  try {
    const res = await fetch(`${base}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "modManager", type, payload, reply: true, timeoutMs: 2500 }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    const body = (await res.json()) as { ok?: boolean };
    return body?.ok === true;
  } catch {
    return false;
  }
}

export async function runModCli(args: readonly string[]): Promise<number | null> {
  const addTarget = flagValue(args, "--add-mod");
  if (addTarget !== null) {
    if (!addTarget) {
      console.error("Usage: petplay --add-mod <path-to-mod-folder-or-mod.json>");
      return 2;
    }
    loadSettings();
    const folder = resolveModFolder(addTarget);
    const info = readModFolder(folder, "user");
    if (info.error != null || info.main == null) {
      console.error(`Cannot add mod at ${folder}: ${info.error ?? "missing main in mod.json"}`);
      return 1;
    }
    const existing = getSetting("extraModPaths");
    const nextPaths = existing.includes(folder) ? existing : [...existing, folder];
    setSetting("extraModPaths", nextPaths);
    const disabled = getSetting("disabledMods");
    if (disabled.includes(info.id)) {
      setSetting("disabledMods", disabled.filter((id) => id !== info.id));
    }
    const modsEnabled = getSetting("userMods");
    const live = modsEnabled && await notifyRunningModManager("LOADMOD", { dir: info.dir });
    console.log(
      `Added mod "${info.name}" (${info.id}) from ${folder}` +
        (live
          ? " (loaded into running PetPlay)"
          : modsEnabled
          ? " (saved; will load on next PetPlay start)"
          : " (saved; enable Mods in Settings -> Mods to load)"),
    );
    return 0;
  }

  const removeTarget = flagValue(args, "--remove-mod");
  if (removeTarget !== null) {
    if (!removeTarget) {
      console.error("Usage: petplay --remove-mod <mod-id-or-path>");
      return 2;
    }
    loadSettings();
    const existing = getSetting("extraModPaths");
    const resolvedTarget = removeTarget.includes("/") || removeTarget.includes("\\") ||
        removeTarget.endsWith("mod.json")
      ? resolveModFolder(removeTarget)
      : null;
    const removedIds: string[] = [];
    const kept = existing.filter((p) => {
      const id = basename(p);
      const match = p === resolvedTarget || id === removeTarget;
      if (match) removedIds.push(id);
      return !match;
    });
    if (removedIds.length === 0) {
      console.error(`No added mod matched "${removeTarget}".`);
      return 1;
    }
    setSetting("extraModPaths", kept);
    let liveCount = 0;
    for (const id of removedIds) {
      if (await notifyRunningModManager("UNLOADMOD", { id })) liveCount++;
    }
    console.log(
      `Removed mod(s): ${removedIds.join(", ")}` +
        (liveCount > 0 ? " (unloaded from running PetPlay)" : ""),
    );
    return 0;
  }

  if (args.includes("--list-mods")) {
    loadSettings();
    const disabled = new Set(getSetting("disabledMods"));
    const mods = rescanMods();
    if (mods.length === 0) {
      console.log("No mods found.");
      return 0;
    }
    for (const mod of mods) {
      const state = mod.error ? `ERROR (${mod.error})` : disabled.has(mod.id) ? "disabled" : "enabled";
      console.log(`${mod.id}\t[${mod.source}]\t${state}\t${mod.name}\t${mod.dir}`);
    }
    return 0;
  }

  return null;
}
