import { assertEquals } from "@std/assert";
import { blocksWholeGame, GameInputBlocking, OVERLAY_INPUT_PRIORITY } from "./gameInputBlocking.ts";

function fixture() {
  const root = { parent: null, userData: { blockGameInput: true }, visible: true };
  const child = { parent: root, userData: {} };
  const state = {
    enabled: true,
    hit: child as typeof child | undefined,
    capture: undefined as { object: typeof child } | undefined,
  };
  const pointer = {
    getEnabled: () => state.enabled,
    getIntersection: () => state.hit == null ? undefined : { object: state.hit },
    getPointerCapture: () => state.capture,
  };
  const blocking = new GameInputBlocking();
  const unregister = blocking.register(pointer, "left");
  return { blocking, state, root, child, unregister };
}

Deno.test("display children block only the interacting hand", () => {
  const { blocking, root } = fixture();
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
  assertEquals(blocking.priority("right", false), 0);
  root.userData.blockGameInput = false;
  assertEquals(blocking.priority("left", false), 0);
});

Deno.test("one pointer can block both hands, and each is taken back on its own", () => {
  const object = { parent: null, userData: { blockGameInput: true } };
  const pointer = {
    getEnabled: () => true,
    getIntersection: () => undefined,
    getPointerCapture: () => ({ object }),
  };
  const blocking = new GameInputBlocking();
  const undoLeft = blocking.register(pointer, "left");
  blocking.register(pointer, "right");
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
  assertEquals(blocking.priority("right", false), OVERLAY_INPUT_PRIORITY);
  undoLeft();
  assertEquals(blocking.priority("left", true), 0);
  assertEquals(blocking.priority("right", false), OVERLAY_INPUT_PRIORITY);
});

Deno.test("a hand taken wherever it points has the focus overlay ahead of its laser", () => {
  const object = { parent: null, userData: { blockGameInput: true } };
  const blocking = new GameInputBlocking();
  blocking.register({
    getEnabled: () => true,
    getIntersection: () => undefined,
    getPointerCapture: () => ({ object, anywhere: true }),
  }, "left");
  const half = Math.SQRT1_2;
  const ahead = (aim: number[]) => {
    assertEquals(blocking.priority("left", false, null, [1, 2, 3], aim), OVERLAY_INPUT_PRIORITY);
    const { origin, point } = blocking.focusTarget("left")!;
    assertEquals(origin, [1, 2, 3]);
    return point.map((n, i) => Math.round((n - origin[i]!) * 1000) / 1000 + 0);
  };
  assertEquals(ahead([0, 0, 0, 1]), [0, 0, -0.3]);
  assertEquals(ahead([0, half, 0, half]), [-0.3, 0, 0], "turned left");
  assertEquals(ahead([half, 0, 0, half]), [0, 0.3, 0], "turned up");
});

Deno.test("capture keeps blocking off-surface and held controls wait for release", () => {
  const { blocking, state, child } = fixture();
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
  state.hit = undefined;
  state.capture = { object: child };
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
  state.capture = undefined;
  assertEquals(blocking.priority("left", true), OVERLAY_INPUT_PRIORITY);
  assertEquals(blocking.priority("left", false), 0);
  assertEquals(blocking.priority("left", true), 0);
});

Deno.test("hidden or disabled pointers cannot acquire blocking", () => {
  const { blocking, state, root } = fixture();
  root.visible = false;
  assertEquals(blocking.priority("left", false), 0);
  root.visible = true;
  state.enabled = false;
  assertEquals(blocking.priority("left", false), 0);
});

Deno.test("multiple pointers retain blocking until all leave; unmount and reset release", () => {
  const { blocking, state, child, unregister } = fixture();
  const unregisterSecond = blocking.register({
    getEnabled: () => true,
    getIntersection: () => ({ object: child }),
    getPointerCapture: () => undefined,
  }, "left");
  state.hit = undefined;
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
  unregisterSecond();
  assertEquals(blocking.priority("left", true), OVERLAY_INPUT_PRIORITY);
  blocking.reset();
  assertEquals(blocking.priority("left", true), 0);
  state.hit = child;
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
  unregister();
  assertEquals(blocking.priority("left", true), 0);
});

Deno.test("focus target follows hits on UI without its own SteamVR overlay", () => {
  const { blocking, state, root, child } = fixture();
  const hit = {
    object: child,
    point: { x: 1, y: 2, z: 3 },
    pointerPosition: { x: 0, y: 1, z: 0 },
  };
  const pointer = {
    getEnabled: () => true,
    getIntersection: () => hit,
    getPointerCapture: () => undefined,
  };
  state.enabled = false;
  blocking.register(pointer, "right");
  blocking.priority("right", false);
  assertEquals(blocking.focusTarget("right"), { point: [1, 2, 3], origin: [0, 1, 0] });
  // Held off the UI: blocking and the overlay stay where they were.
  hit.object = { parent: null, userData: {} } as unknown as typeof child;
  blocking.priority("right", true);
  assertEquals(blocking.focusTarget("right")?.point, [1, 2, 3]);
  blocking.priority("right", false);
  assertEquals(blocking.focusTarget("right"), null);
  // Displays carry their own overlay.
  hit.object = child;
  (root.userData as Record<string, unknown>).steamVrInputOverlay = true;
  assertEquals(blocking.priority("right", false), OVERLAY_INPUT_PRIORITY);
  assertEquals(blocking.focusTarget("right"), null);
});

Deno.test("UI drawn by another actor blocks, also over a display and through a held grab", () => {
  const { blocking, root, child, state } = fixture();
  const hit = { sourceId: "settings", distance: 1, cursorPlane: [1, 2, 3, 0, 0, 1] as const };
  // Nothing of webxr's own under the laser.
  state.hit = undefined;
  assertEquals(blocking.priority("left", false, hit, [0, 1, 0]), OVERLAY_INPUT_PRIORITY);
  assertEquals(blocking.focusTarget("left"), { point: [1, 2, 3], origin: [0, 1, 0] });
  assertEquals(blocking.priority("right", false), 0);
  // A grab keeps the focus while the laser is off the window: the overlay stays put.
  const off = { sourceId: "settings", distance: Infinity, cursorPlane: null };
  assertEquals(blocking.priority("left", true, off, [5, 5, 5]), OVERLAY_INPUT_PRIORITY);
  assertEquals(blocking.focusTarget("left"), { point: [1, 2, 3], origin: [0, 1, 0] });
  // The display behind the window does not count.
  state.hit = child;
  (root.userData as Record<string, unknown>).steamVrInputOverlay = true;
  blocking.priority("left", false, hit, [0, 1, 0]);
  assertEquals(blocking.isOnDisplay("left"), false);
  assertEquals(blocking.focusTarget("left")?.point, [1, 2, 3]);
  state.hit = undefined;
  assertEquals(blocking.priority("left", false), 0);
  assertEquals(blocking.focusTarget("left"), null);
});

Deno.test("the nearest blockGameInput flag decides", () => {
  const { blocking, child, root } = fixture();
  (child.userData as Record<string, unknown>).blockGameInput = false;
  assertEquals(blocking.priority("left", false), 0);
  (child.userData as Record<string, unknown>).blockGameInput = true;
  (root.userData as Record<string, unknown>).blockGameInput = false;
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
});

Deno.test("a display under the laser counts as on-display; other PetPlay UI does not", () => {
  const { blocking, state, root, child } = fixture();
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
  assertEquals(blocking.isOnDisplay("left"), false);
  root.userData = { blockGameInput: true, steamVrInputOverlay: true } as typeof root.userData;
  blocking.priority("left", false);
  assertEquals(blocking.isOnDisplay("left"), true);
  assertEquals(blocking.isOnDisplay("right"), false);
  // A held click that slides off keeps it, like the blocking; letting go ends it.
  state.hit = undefined;
  blocking.priority("left", true);
  assertEquals(blocking.isOnDisplay("left"), true);
  blocking.priority("left", false);
  assertEquals(blocking.isOnDisplay("left"), false);
  state.hit = child;
  blocking.priority("left", false);
  blocking.reset();
  assertEquals(blocking.isOnDisplay("left"), false);
});

Deno.test("flat M2 routes to the hovered desktop and releases there after the ray leaves", () => {
  const events: unknown[] = [];
  const display = {
    parent: null,
    userData: { blockGameInput: true, onDisplayMouse: (event: unknown) => events.push(event) },
  };
  let hit: { object: typeof display; uv: { x: number; y: number } } | undefined = {
    object: display,
    uv: { x: 0.3, y: 0.8 },
  };
  const blocking = new GameInputBlocking();
  blocking.register({
    getEnabled: () => true,
    getIntersection: () => hit,
    getPointerCapture: () => undefined,
  }, "right");
  assertEquals(blocking.desktopRightButton("left", true), false);
  assertEquals(blocking.desktopRightButton("right", true), true);
  assertEquals(blocking.desktopRightButton("right", true), true); // no duplicate press
  hit = undefined;
  assertEquals(blocking.desktopRightButton("right", false), true);
  assertEquals(blocking.desktopRightButton("right", false), false);
  assertEquals(events.length, 2);
  assertEquals(events, [
    { kind: "button", button: "right", pressed: true, x: 0.3, y: 1 - 0.8 },
    { kind: "button", button: "right", pressed: false, x: 0.3, y: 1 - 0.8 },
  ]);
  assertEquals(blocking.desktopRightButton("right", true), false);
});

Deno.test("flat M2 release uses the current position on the same display; reset releases held M2", () => {
  const events: unknown[] = [];
  const display = {
    parent: null,
    userData: { blockGameInput: true, onDisplayMouse: (event: unknown) => events.push(event) },
  };
  const hit = { object: display, uv: { x: 0.1, y: 0.5 } };
  const blocking = new GameInputBlocking();
  blocking.register({
    getEnabled: () => true,
    getIntersection: () => hit,
    getPointerCapture: () => undefined,
  }, "right");
  blocking.desktopRightButton("right", true);
  hit.uv.x = 0.7;
  blocking.desktopRightButton("right", false);
  assertEquals(events[1], { kind: "button", button: "right", pressed: false, x: 0.7, y: 0.5 });
  blocking.desktopRightButton("right", true);
  blocking.reset();
  assertEquals(events.length, 4);
  assertEquals(blocking.desktopRightButton("right", false), false);
});

Deno.test("free look clears both hands' input blocking until M2 is released", () => {
  const { blocking } = fixture();
  blocking.priority("left", false);
  assertEquals(blocking.isBlocked("left"), true);
  // M2 misses on the aiming hand, while the parked left hand overlaps UI.
  assertEquals(blocking.desktopRightButton("right", true), false);
  assertEquals(blocking.isBlocked("left"), false);
  assertEquals(blocking.priority("left", true), 0);
  assertEquals(blocking.focusTarget("left"), null);
  assertEquals(blocking.isOnDisplay("left"), false);
  blocking.desktopRightButton("right", false);
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
});

Deno.test("blocking a whole game leaves the free hand its walking", () => {
  const blocks = (left: [boolean, boolean], right: [boolean, boolean]) =>
    blocksWholeGame({
      left: { onUi: left[0], inUse: left[1] },
      right: { onUi: right[0], inUse: right[1] },
    });
  const results = [
    blocks([false, true], [false, true]), // Nothing on the UI.
    blocks([false, false], [true, false]), // Pointing: the coming click must not get through.
    blocks([false, true], [true, false]), // Walking with a laser resting on a display.
    blocks([false, true], [true, true]), // Clicking while walking.
    blocks([true, false], [false, true]), // The same with the hands swapped.
    blocks([true, false], [true, true]),
  ];
  const expected = [false, true, false, true, false, true];
  if (results.join() !== expected.join()) throw new Error(`got ${results}, expected ${expected}`);
});

Deno.test("a loose block ends at once while controls are held, unless the UI took the hand too", () => {
  const object = { parent: null, userData: { blockGameInput: true } };
  let hit: { object: typeof object; loose?: boolean } | undefined = { object, loose: true };
  const blocking = new GameInputBlocking();
  blocking.register({
    getEnabled: () => true,
    getIntersection: () => undefined,
    getPointerCapture: () => hit,
  }, "left");
  assertEquals(blocking.priority("left", false), OVERLAY_INPUT_PRIORITY);
  hit = undefined;
  assertEquals(blocking.priority("left", true), 0);
  hit = { object, loose: true };
  blocking.priority("left", true);
  hit = { object };
  blocking.priority("left", true);
  hit = undefined;
  assertEquals(blocking.priority("left", true), OVERLAY_INPUT_PRIORITY);
  assertEquals(blocking.priority("left", false), 0);
});
