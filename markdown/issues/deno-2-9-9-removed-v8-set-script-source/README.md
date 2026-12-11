# Deno 2.9.9 / V8 removed `Debugger.setScriptSource` (LiveEdit)

Status: open (2026-12-11; temporarily pinned to Deno 2.9.8)

## What happens

V8 permanently removed LiveEdit and the CDP `Debugger.setScriptSource` method (no flag to re-enable). Upgrading past Deno 2.9.8 breaks every feature that patches loaded modules through `node:inspector` `Debugger.setScriptSource`.

Current workaround: stay on Deno 2.9.8 until replaced.

## Affected code

1. **Stageforge `HotReload` / `HotPatch`** (`submodules/stageforge/src/lib/HotPatch.ts:201`, `submodules/stageforge/src/lib/HotReload.ts`)
   - Powers `--watch-webxr` (`petplay/petplayServer.ts:386`), `ui/main.ts:49`, `rdp/main.ts:120`, and `utils/xr-client-bridge.ts:334`.
   - Falls back to actor `reload` (`__SNAPSHOT__` / `__RESTORE__`) for actors that define it, which still works, but in-place function patching and main-process patching stop working.
2. **Coop `peer-patch`** (`classes/peerPatch.ts`, `utils/peer-patch.ts`, `petplay/peers.ts:1307`)
   - Sends emitted JS over Stageforge `HOTPATCH` to trusted peers; relies on `HotPatch.ts`.
3. **Modloader `patch()` on top-level functions** (`classes/mods/patch.ts:213`)
   - `before` / `replace` / `after` hooks on top-level functions use `Debugger.setScriptSource`.
   - `Class.method` hooks already wrap `Class.prototype[method]` directly (`classes/mods/patch.ts:166`) and are unaffected. The rest of the modloader (`mod.shell`, `mod.loadInto`, `PostMan.create`) is unaffected.

## Long-term direction

Replace `Debugger.setScriptSource` with a **load-time dormant hook transform via `node:module` `registerHooks()`** (no bundler required).

Verified on Deno 2.9.8:
- `registerHooks({ load })` from `node:module` is natively supported (synchronous).
- Calling `next(url, ctx)` inside `load` already returns Deno's transpiled JS (including TS/JSX), so the hook only needs a lightweight JS AST rewrite (using `acorn`, already a dependency) on local `file://` modules outside `node_modules`.

### Design sketch

- **Always-on dormant guard** in every top-level function and class method so runtime perf hooks, hot-patches, and mod hooks can attach to an already-running session at any time without needing a special startup flag:
  ```js
  let __h_foo = null;
  export function foo(a, b) {
    if (__h_foo !== null) return __h_foo(this, arguments);
    // original body untouched
  }
  ```
  - When unpatched (`__h_foo === null`): no extra stack frame, no `arguments` allocation, exact line numbers, negligible overhead.
  - When patched/hooked: `<1 ms` swap instead of V8's ~2 s full-heap walk freeze (`submodules/stageforge/src/lib/HotPatch.ts:196`, `classes/mods/patch.ts:22`), and removing a hook immediately returns the function to native speed.
- **Per-module scope closure** appended at EOF (`__hot.registerScope(import.meta.url, (code) => eval(code))`) so `HotPatch` / `peer-patch` can evaluate replacement function bodies inside the module's exact lexical scope (preserving module `let`/`const` state and imports).
- **Shared hook table** between `HotPatch` and `classes/mods/patch.ts`:
  - Eliminates V8 LiveEdit restrictions (`BlockedByTopLevelEsModuleChange`, class method refusal, 4-try padding hack in `classes/mods/patch.ts:212`).
  - Hot-patching a module no longer wipes out active mod hooks.
- **Structural edits** continue falling back to Stageforge `__SNAPSHOT__` / `__RESTORE__` reload.

### Known limitations vs. V8 LiveEdit

- Inline anonymous closures already created inside another function (e.g. an active `setInterval(() => { ... })` capturing outer-call locals) won't retroactively update until the outer function runs again (same as bundler HMR). Top-level functions, class methods, and callbacks calling into them update live.
- Hooks are per-isolate and must be registered before local modules load (main process via `--preload` or early bootstrap; Stageforge worker bootstrap before importing the actor module).

## Things to verify when implementing

1. Whether `--preload` applies to `new Worker(..., { type: "module" })` in Deno or if Stageforge's worker bootstrap (`submodules/stageforge/src/lib/PostalService.ts`) should call `registerHooks()` before dynamically importing the actor entry module.
2. Whether `registerHooks` intercepts embedded modules in `deno compile` release builds, or if `utils/build.ts` should run the same transform as a pre-compile step so user mod `patch()` and `peer-patch` keep working in release builds (`utils/compiled-smoke.ts`).
3. Disk cache (keyed by content hash) for transformed JS so cold-start overhead stays minimal.
