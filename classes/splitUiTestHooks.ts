/**
 * Lets a `--novr` playtest run the split UI: the wrist menu and Settings in their own `chromeUi`
 * and `settingsUi` actors, with a stand-in for the decoupled renderer's ray arbiter
 * (`tests/playtest/lib/arbiterRig.ts`), which there is none of without OpenVR. `webxr` registers these hooks; the playtest, running inside
 * `webxr`, calls them (it cannot import `petplay/webxr.ts`, which would start a second actor).
 */
export type SplitUiHooks = {
  /**
   * Starts `chromeUi` and `settingsUi` against `arbiter` (the actor that receives their scenes and
   * `SETRAYGRABLOCK`s, webxr's own grab locks included, and sends `RAYFOCUS`). Returns webxr's,
   * chromeUi's and settingsUi's ids.
   */
  attach(
    arbiter: string,
  ): Promise<{ webxr: string; chrome: string | null; settings: string | null }>;
  /**
   * Stops `chromeUi` and `settingsUi` and drops the arbiter; the wrist menu and Settings return to
   * webxr's own scene.
   */
  detach(): Promise<void>;
};

let hooks: SplitUiHooks | null = null;

export function setSplitUiHooks(next: SplitUiHooks | null): void {
  hooks = next;
}

export function getSplitUiHooks(): SplitUiHooks | null {
  return hooks;
}
