/**
 * The split UI in a `--novr` playtest, as VR runs it: the wrist menu in `chromeUi`, Settings in
 * `settingsUi`, and a stand-in for the decoupled renderer's ray arbiter (`arbiterRig.ts`) deciding
 * which actor each controller ray belongs to.
 *
 * {@link useSplit} starts it once per script (the server is the script's own) and then arbitrates
 * both controllers' rays every frame, as the renderer does at vsync, so steps just aim, squeeze and
 * wait frames. What the actors draw is read back from the arbiter's merged scene (surfaces and
 * texts), the same scene the renderer would draw, whichever actor it came from.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext } from "../../../utils/playtest.ts";
import { PostMan } from "../../../submodules/stageforge/mod.ts";
import { getSplitUiHooks } from "../../../classes/splitUiTestHooks.ts";
import { RAY_CLICK_MS } from "../../../classes/environment/rayClick.ts";
import { aim } from "./steps.ts";

export type Hand = "left" | "right";
type FocusSnapshot = Record<Hand, { sourceId: string | null }>;

export type Surface = {
  id: string;
  matrix: THREE.Matrix4;
  center: THREE.Vector3;
  /** Unit axes of the quad: right, up, and the normal it faces. */
  right: THREE.Vector3;
  up: THREE.Vector3;
  normal: THREE.Vector3;
  width: number;
  height: number;
};

export type ShownText = {
  text: string;
  surfaceId: string | null;
  at: THREE.Vector3;
  alpha: number;
};

export type Split = {
  rig: string;
  webxr: string;
  chrome: string;
  settings: string | null;
  /** Which actor the arbiter gave `hand`'s ray to on the last arbitrated frame. */
  focus: (hand: Hand) => string | null;
  /** Every UI surface in the merged scene. */
  surfaces: () => Promise<Surface[]>;
  /** The first surface whose id starts with `prefix` (`chrome:`, `settings:`, …). */
  surface: (prefix: string) => Promise<Surface | null>;
  /** Every drawn text, optionally only those on surfaces starting with `prefix`. */
  texts: (prefix?: string) => Promise<ShownText[]>;
  /** Asks an actor something and waits for the reply. */
  ask: <T>(target: string, type: string, payload?: unknown) => Promise<T>;
};

const KEY = "__petplaySplitUi";

export async function ask<T>(target: string, type: string, payload: unknown = null): Promise<T> {
  return await PostMan.PostMessage({ target, type, payload }, true) as T;
}

/** A hand's target ray as webxr forwards it to the UI actors (no laser offset in a playtest). */
function rayOf(ctx: PlaytestContext, hand: Hand): number[] {
  const state = ctx.t.input[hand];
  return new THREE.Matrix4().compose(
    new THREE.Vector3(...state.position),
    new THREE.Quaternion(...state.quaternion),
    new THREE.Vector3(1, 1, 1),
  ).toArray();
}

function toSurface(raw: { id: string; matrix: number[] }): Surface {
  const matrix = new THREE.Matrix4().fromArray(raw.matrix);
  const right = new THREE.Vector3().setFromMatrixColumn(matrix, 0);
  const up = new THREE.Vector3().setFromMatrixColumn(matrix, 1);
  return {
    id: raw.id,
    matrix,
    center: new THREE.Vector3().setFromMatrixPosition(matrix),
    width: right.length(),
    height: up.length(),
    right: right.normalize(),
    up: up.normalize(),
    normal: new THREE.Vector3().setFromMatrixColumn(matrix, 2).normalize(),
  };
}

/** Feeds the head pose chromeUi places the wrist menu by, as webxr forwards OpenVR's. */
function syncHmd(ctx: PlaytestContext) {
  const device = (ctx.host as unknown as {
    xrDevice: {
      position: { x: number; y: number; z: number };
      quaternion: { x: number; y: number; z: number; w: number };
    };
  }).xrDevice;
  ctx.t.input.hmd = {
    position: [device.position.x, device.position.y, device.position.z],
    quaternion: [
      device.quaternion.x,
      device.quaternion.y,
      device.quaternion.z,
      device.quaternion.w,
    ],
  };
}

/**
 * Starts the split UI for this script, or returns the one already running. Null (with a failed
 * expectation) when it cannot start.
 */
export async function useSplit(ctx: PlaytestContext): Promise<Split | null> {
  const existing = (globalThis as Record<string, unknown>)[KEY] as Split | undefined;
  if (existing) return existing;
  const hooks = getSplitUiHooks();
  if (!ctx.expect(hooks, "webxr registered the split-UI hooks")) return null;
  syncHmd(ctx);
  const rig = String(await PostMan.create("./arbiterRig.ts", import.meta.url));
  const { webxr, chrome, settings } = await hooks!.attach(rig);
  if (!ctx.expect(chrome, "chromeUi started")) return null;
  await ask(rig, "STARTRIG", { webxr });

  // Arbitrate both rays once per frame, one request in flight at a time.
  let focus: FocusSnapshot | null = null;
  let inFlight = false;
  // deno-lint-ignore no-explicit-any
  const internal = (ctx.host.rootStore.getState() as any).internal;
  internal.scheduler.register(() => {
    syncHmd(ctx);
    if (inFlight) return;
    inFlight = true;
    ask<{ focus?: FocusSnapshot }>(rig, "RAYS", {
      left: rayOf(ctx, "left"),
      right: rayOf(ctx, "right"),
    }).then((reply) => {
      if (reply.focus) focus = reply.focus;
    }).catch(() => {}).finally(() => inFlight = false);
  }, { priority: -1e9 + 1, rootId: internal.rootId });

  const surfaces = async () => {
    const { surfaces } = await ask<{ surfaces: { id: string; matrix: number[] }[] }>(
      rig,
      "GETRIG",
    );
    return surfaces.map(toSurface);
  };
  const split: Split = {
    rig,
    webxr,
    chrome: chrome!,
    settings,
    focus: (hand) => focus?.[hand].sourceId ?? null,
    surfaces,
    surface: async (prefix) => (await surfaces()).find((s) => s.id.startsWith(prefix)) ?? null,
    texts: async (prefix) => {
      const texts = await ask<(Omit<ShownText, "at"> & { at: number[] })[]>(
        rig,
        "GETTEXTS",
      );
      return texts
        .filter((t) => prefix == null || (t.surfaceId?.startsWith(prefix) ?? false))
        .map((t) => ({ ...t, at: new THREE.Vector3(...t.at) }));
    },
    ask,
  };
  const ready = await ctx.waitFor(
    async () => {
      const { sources } = await ask<{ sources: string[] }>(rig, "GETRIG");
      return sources.includes("webxr") && sources.includes("chrome");
    },
    "the arbiter receives webxr's and chromeUi's scenes",
    10000,
  );
  if (!ready) return null;
  (globalThis as Record<string, unknown>)[KEY] = split;
  return split;
}

type UiState = {
  hands: Record<Hand, { focused: boolean; triggerDown: boolean }> | null;
  host: { steppedFrames: number } | null;
};

/** The first text on `prefix`'s surfaces that is `text`, or that `text` accepts. */
export async function findText(
  split: Split,
  prefix: string,
  text: string | ((text: string) => boolean),
): Promise<ShownText | undefined> {
  const wanted = typeof text === "string" ? (shown: string) => shown === text : text;
  return (await split.texts(prefix)).find((shown) => wanted(shown.text));
}

/**
 * Waits for `text` on `prefix`'s surfaces, then points at it straight on and clicks. The actor that
 * draws it gets the ray and the trigger from webxr, which passes them on when it sends a frame, so
 * the trigger is held until it has arrived there: a press of a few frames can fall in between.
 */
export async function pressText(
  ctx: PlaytestContext,
  split: Split,
  prefix: "chrome:" | "settings:",
  text: string,
  hand: Hand = "right",
): Promise<boolean> {
  if (!await ctx.waitFor(() => findText(split, prefix, text), `${text} shows`, 10_000)) {
    return false;
  }
  const actor = () =>
    prefix === "chrome:"
      ? split.ask<UiState>(split.chrome, "GETCHROMEUI")
      : split.ask<UiState>(split.settings!, "GETSETTINGSUI");
  const arrived = async (is: "focused" | "triggerDown") =>
    (await actor()).hands?.[hand][is] === true;
  // What just opened is drawn before it is laid out. Only the actor's own frames tell that a text
  // stays where it is: a busy actor draws none for a while. It draws all the time it is pointed at.
  let at: THREE.Vector3 | null = null;
  for (let tries = 0; tries < 50; tries++) {
    const next = (await findText(split, prefix, text))?.at;
    const surface = await split.surface(prefix);
    if (!ctx.expect(next && surface, `${text} stays on a surface`)) return false;
    if (at && next!.distanceTo(at) < 1e-4) break;
    at = next!;
    aim(ctx, hand, surface!.normal.clone().multiplyScalar(0.4).add(at), at);
    if (!await ctx.waitFor(() => arrived("focused"), `the ray reaches ${text}`)) return false;
    const drawn = (await actor()).host?.steppedFrames ?? 0;
    const more = async () => ((await actor()).host?.steppedFrames ?? 0) >= drawn + 5;
    if (!await ctx.waitFor(more, `${text} is drawn while pointed at`)) return false;
  }
  await ctx.settle();
  const input = ctx.t.input[hand];
  const downAt = performance.now();
  input.trigger = true;
  const pressed = await ctx.waitFor(() => arrived("triggerDown"), `the press reaches ${text}`);
  input.trigger = false;
  const held = Math.round(performance.now() - downAt);
  await ctx.waitFor(async () => !await arrived("triggerDown"), `the release reaches ${text}`);
  const taken = Math.round(performance.now() - downAt);
  if (taken > RAY_CLICK_MS / 2) {
    ctx.note(`${text}: held for ${held} ms, over in the actor after ${taken} ms`);
  }
  await ctx.settle();
  if (hand === "left") ctx.t.parkLeftHand();
  return pressed;
}

/** What `prefix`'s actor shows and is doing, for the notes of a failed step. */
export async function describeUi(split: Split, prefix: "chrome:" | "settings:"): Promise<string> {
  const reply = prefix === "chrome:"
    ? await split.ask<UiState>(split.chrome, "GETCHROMEUI")
    : await split.ask<UiState>(split.settings!, "GETSETTINGSUI");
  const shown = (await split.texts(prefix)).map((shown) => shown.text).join(" | ");
  return `${prefix} shows ${shown}; ${JSON.stringify(reply)}; right ray ${split.focus("right")}`;
}
