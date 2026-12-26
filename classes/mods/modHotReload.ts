/**
 * Dev hot-reload watcher for loaded PetPlay mods (`--watch-webxr`).
 *
 * Stageforge's built-in `HotReload` discovers static imports via `deno info`, which cannot see
 * modules dynamically imported by mods (`modHost`, `webxr`, `settingsUi`). This watcher monitors
 * each running local `file:` mod folder, runs `deno task check` for in-repo mods, emits changed
 * `.ts`/`.tsx` modules with stageforge's `emitModule`, and applies V8 `HOTPATCH` in-place to
 * `webxr`, `settingsUi`, the mod's host, and its child actors — then bumps `MODHOTBUMP` so React
 * remounts the patched mod overlay without restarting `webxr`.
 */
import { fromFileUrl, toFileUrl } from "@std/path";
import { PostMan, System } from "../../submodules/stageforge/mod.ts";
import {
  denoCompilerOptions,
  emitModule,
  type PatchModule,
  type PatchResult,
} from "../../submodules/stageforge/src/lib/HotPatch.ts";

const EXCLUDE_SEGMENTS = new Set([
  "node_modules",
  ".git",
  "dist",
  "tmp",
  "_scratch",
  "target",
  "__pycache__",
]);

export function isModHotReloadEnabled(): boolean {
  const raw = Deno.args.findLast((a) => a === "--watch-webxr" || a.startsWith("--watch-webxr="));
  if (raw == null) return false;
  const value = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(value === "0" || value === "false" || value === "off" || value === "no");
}

export type ModHotReloaderHost = {
  getShell(): string | null;
  getModHost(modId: string): string | null;
  restartMod(modId: string): Promise<void>;
  log(message: string): void;
};

type WatchedMod = {
  modId: string;
  dirPath: string;
  watcher: Deno.FsWatcher;
  pending: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
};

export class ModHotReloader {
  private readonly watched = new Map<string, WatchedMod>();
  private compilerOptions: Record<string, unknown> | null = null;
  private readonly repoRoot: string;

  constructor(private readonly host: ModHotReloaderHost) {
    this.repoRoot = Deno.cwd();
  }

  watch(modId: string, dirUrl: string): void {
    if (!dirUrl.startsWith("file:")) return;
    let dirPath: string;
    try {
      dirPath = fromFileUrl(dirUrl);
    } catch {
      return;
    }
    const existing = this.watched.get(modId);
    if (existing?.dirPath === dirPath) return;
    this.unwatch(modId);

    let watcher: Deno.FsWatcher;
    try {
      watcher = Deno.watchFs(dirPath, { recursive: true });
    } catch (error) {
      this.host.log(`[mod-hot] cannot watch ${modId} (${dirPath}): ${error}`);
      return;
    }

    const entry: WatchedMod = {
      modId,
      dirPath,
      watcher,
      pending: new Set(),
      timer: null,
      running: null,
    };
    this.watched.set(modId, entry);

    void (async () => {
      try {
        for await (const event of watcher) {
          if (
            event.kind !== "modify" &&
            event.kind !== "create" &&
            event.kind !== "rename"
          ) {
            continue;
          }
          for (const path of event.paths) {
            if (!/\.(m?[jt]sx?)$/.test(path)) continue;
            if (/[._]test\.(m?[jt]sx?)$/.test(path)) continue;
            const parts = path.split(/[\\/]/);
            if (parts.some((p) => EXCLUDE_SEGMENTS.has(p))) continue;
            entry.pending.add(path);
          }
          if (entry.pending.size > 0) this.schedule(entry);
        }
      } catch {
        // watcher closed on unwatch/shutdown
      }
    })();
  }

  unwatch(modId: string): void {
    const entry = this.watched.get(modId);
    if (!entry) return;
    this.watched.delete(modId);
    if (entry.timer !== null) clearTimeout(entry.timer);
    try {
      entry.watcher.close();
    } catch {
      // already closed
    }
  }

  stopAll(): void {
    for (const id of [...this.watched.keys()]) this.unwatch(id);
  }

  private schedule(entry: WatchedMod): void {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      entry.running ??= this.flush(entry).finally(() => {
        entry.running = null;
        if (entry.pending.size > 0 && this.watched.get(entry.modId) === entry) {
          this.schedule(entry);
        }
      });
    }, 180);
  }

  private async flush(entry: WatchedMod): Promise<void> {
    const changed = [...entry.pending];
    entry.pending.clear();
    if (changed.length === 0) return;

    const names = changed.map((f) => f.split(/[\\/]/).pop() ?? f).join(", ");

    // Run `deno task check` for mods inside the PetPlay workspace so broken edits don't apply.
    const inRepo = changed.some((f) => f.startsWith(this.repoRoot));
    if (inRepo) {
      const ok = await this.passesCheck(names);
      if (!ok) return;
    }

    this.compilerOptions ??= await denoCompilerOptions();
    const modules: PatchModule[] = [];
    for (const file of changed) {
      try {
        const source = await emitModule(file, this.compilerOptions);
        modules.push({ url: toFileUrl(file).href, source });
      } catch (error) {
        const msg = `${names}: emit failed (${
          error instanceof Error ? error.message : String(error)
        })`;
        this.host.log(`[mod-hot] ${msg}`);
        this.toast("Not hot reloaded", msg, "warning");
        return;
      }
    }

    const targets = await this.collectTargets(entry.modId);
    let patchedCount = 0;
    let refusedOnShell = false;
    let refusedOnModActor = false;
    let refusedDetail = "";
    const shell = this.host.getShell();

    for (const target of targets) {
      try {
        const result = await PostMan.PostMessage(
          { target, type: "HOTPATCH", payload: { modules } },
          true,
        ) as PatchResult | null;
        if (!result) continue;
        if (result.status === "patched") {
          patchedCount++;
          if (target === shell) {
            await PostMan.PostMessage(
              { target, type: "MODHOTBUMP", payload: null },
              true,
            ).catch(() => {});
          }
        } else if (result.status === "structural" || result.status === "blocked") {
          refusedDetail = result.detail ?? result.status;
          if (target === shell) refusedOnShell = true;
          else refusedOnModActor = true;
        }
      } catch {
        // target may have stopped
      }
    }

    if (refusedOnModActor && !refusedOnShell) {
      this.host.log(`[mod-hot] ${names}: restarting mod ${entry.modId} (${refusedDetail})`);
      await this.host.restartMod(entry.modId);
      this.toast("Hot reload", `${names}: restarted mod ${entry.modId}`, "info");
      return;
    }

    if (refusedOnShell && shell) {
      const msg = `${names}: reloading webxr for ${entry.modId} (${refusedDetail})`;
      this.host.log(`[mod-hot] ${msg}`);
      this.toast("Hot reload", msg, "info");
      await PostMan.PostMessage(
        { target: System, type: "RELOAD", payload: { actorId: shell } },
        true,
      ).catch((error) => {
        this.host.log(`[mod-hot] webxr reload failed: ${error}`);
      });
      return;
    }

    if (patchedCount > 0) {
      const msg = `${names}: patched mod ${entry.modId}`;
      this.host.log(`[mod-hot] ${msg}`);
      this.toast("Hot reload", msg, "info");
    } else {
      this.host.log(`[mod-hot] ${names}: no target patched for ${entry.modId} (unchanged or absent)`);
    }
  }

  private async collectTargets(modId: string): Promise<string[]> {
    const out = new Set<string>();
    const shell = this.host.getShell();
    if (shell) out.add(shell);

    const settingsUi = await PostMan.find("settingsUi").catch(() => null);
    if (settingsUi) out.add(String(settingsUi));

    const modHost = this.host.getModHost(modId);
    if (modHost) {
      out.add(modHost);
      try {
        const status = await PostMan.PostMessage(
          { target: modHost, type: "STATUS", payload: null },
          true,
        ) as { contacts?: string[] } | null;
        for (const c of status?.contacts ?? []) {
          if (c) out.add(String(c));
        }
      } catch {
        // ignore
      }
    }
    return [...out];
  }

  private async passesCheck(names: string): Promise<boolean> {
    try {
      const out = await new Deno.Command(Deno.execPath(), {
        args: ["task", "check"],
        stdout: "piped",
        stderr: "piped",
      }).output();
      if (out.success) return true;
      const err = new TextDecoder().decode(out.stderr || out.stdout).trim().split("\n")[0] ??
        "type check failed";
      this.host.log(`[mod-hot] ${names}: check failed: ${err}`);
      this.toast("Not hot reloaded", `${names}: ${err}`, "warning");
      return false;
    } catch {
      return true;
    }
  }

  private toast(title: string, content: string, tone: "info" | "warning"): void {
    const shell = this.host.getShell();
    if (!shell) return;
    PostMan.PostMessage({
      target: shell,
      type: "TOAST",
      payload: {
        title,
        content,
        source: "mod-hot-reload",
        hud: tone === "info" ? { kind: "undo", icon: "🔥" } : {},
        tone,
        timeoutMs: tone === "info" ? 3500 : 7000,
      },
    });
  }
}
