import { assertEquals } from "@std/assert";
import { DisplayDragCoordinator } from "./dragSession.ts";
import type { DisplayMouseLogicEvent, DisplayMouseSink } from "./mouse.ts";

function createTestHarness() {
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;
  const coordinator = new DisplayDragCoordinator({
    stableClickHoldMs: 180,
    setTimer: (fn) => {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      timers.delete(timer as unknown as number);
    },
  });
  const fireAllTimers = () => {
    for (const [id, fn] of [...timers.entries()]) {
      timers.delete(id);
      fn();
    }
  };
  return { coordinator, fireAllTimers, pendingTimerCount: () => timers.size };
}

function croppedSink(
  events: DisplayMouseLogicEvent[],
  crop: { x: number; y: number; width: number; height: number },
): DisplayMouseSink {
  return (event) => {
    events.push({
      ...event,
      x: crop.x + event.x * crop.width,
      y: crop.y + event.y * crop.height,
    });
  };
}

Deno.test("DisplayDragCoordinator: quick click on single display uses stable start coordinates", () => {
  const { coordinator, pendingTimerCount } = createTestHarness();
  const events: DisplayMouseLogicEvent[] = [];
  const surfaceA = Symbol("A");
  const sinkA = croppedSink(events, { x: 0, y: 0, width: 0.5, height: 1 });

  coordinator.pointerDown({
    pointerId: 1,
    nativeButton: 0,
    button: "left",
    domain: "local",
    surfaceId: surfaceA,
    sink: sinkA,
    coords: { x: 0.4, y: 0.5 },
  });
  // Small hand jitter during click should not move the click target.
  assertEquals(
    coordinator.pointerMove({
      pointerId: 1,
      domain: "local",
      surfaceId: surfaceA,
      sink: sinkA,
      coords: { x: 0.42, y: 0.52 },
    }),
    "handled",
  );
  assertEquals(events, []);

  assertEquals(
    coordinator.pointerUp({
      pointerId: 1,
      domain: "local",
      surfaceId: surfaceA,
      sink: sinkA,
      coords: { x: 0.42, y: 0.52 },
    }),
    true,
  );
  assertEquals(pendingTimerCount(), 0);
  assertEquals(events, [
    { kind: "move", x: 0.2, y: 0.5 },
    { kind: "button", button: "left", pressed: true, x: 0.2, y: 0.5 },
    { kind: "button", button: "left", pressed: false, x: 0.2, y: 0.5 },
  ]);
});

Deno.test("DisplayDragCoordinator: drags window from display A to display B on the same desktop", () => {
  const { coordinator, fireAllTimers } = createTestHarness();
  const desktopEvents: DisplayMouseLogicEvent[] = [];
  const surfaceA = Symbol("A");
  const surfaceB = Symbol("B");
  // Display A is left monitor (0..0.5), Display B is right monitor (0.5..1.0).
  const sinkA = croppedSink(desktopEvents, { x: 0, y: 0, width: 0.5, height: 1 });
  const sinkB = croppedSink(desktopEvents, { x: 0.5, y: 0, width: 0.5, height: 1 });

  coordinator.pointerDown({
    pointerId: 7,
    nativeButton: 0,
    button: "left",
    domain: "local",
    surfaceId: surfaceA,
    sink: sinkA,
    coords: { x: 0.8, y: 0.2 },
  });
  fireAllTimers();

  // Move within Display A, then cross onto Display B, then release on Display B.
  assertEquals(
    coordinator.pointerMove({
      pointerId: 7,
      domain: "local",
      surfaceId: surfaceA,
      sink: sinkA,
      coords: { x: 0.9, y: 0.2 },
    }),
    "handled",
  );
  assertEquals(
    coordinator.pointerMove({
      pointerId: 7,
      domain: "local",
      surfaceId: surfaceB,
      sink: sinkB,
      coords: { x: 0.2, y: 0.3 },
    }),
    "handled",
  );
  assertEquals(
    coordinator.pointerUp({
      pointerId: 7,
      domain: "local",
      surfaceId: surfaceB,
      sink: sinkB,
      coords: { x: 0.4, y: 0.4 },
    }),
    true,
  );

  assertEquals(desktopEvents, [
    { kind: "move", x: 0.4, y: 0.2 },
    { kind: "button", button: "left", pressed: true, x: 0.4, y: 0.2 },
    { kind: "move", x: 0.4, y: 0.2 },
    { kind: "move", x: 0.45, y: 0.2 },
    { kind: "move", x: 0.6, y: 0.3 },
    { kind: "move", x: 0.7, y: 0.4 },
    { kind: "button", button: "left", pressed: false, x: 0.7, y: 0.4 },
  ]);
});

Deno.test("DisplayDragCoordinator: fast cross-display drag promotes before hold timer expires", () => {
  const { coordinator, pendingTimerCount } = createTestHarness();
  const desktopEvents: DisplayMouseLogicEvent[] = [];
  const surfaceA = Symbol("A");
  const surfaceB = Symbol("B");
  const sinkA = croppedSink(desktopEvents, { x: 0, y: 0, width: 0.5, height: 1 });
  const sinkB = croppedSink(desktopEvents, { x: 0.5, y: 0, width: 0.5, height: 1 });

  coordinator.pointerDown({
    pointerId: 2,
    nativeButton: 0,
    button: "left",
    domain: "local",
    surfaceId: surfaceA,
    sink: sinkA,
    coords: { x: 0.8, y: 0.1 },
  });
  // Cross onto Display B before STABLE_CLICK_HOLD_MS fires.
  coordinator.pointerMove({
    pointerId: 2,
    domain: "local",
    surfaceId: surfaceB,
    sink: sinkB,
    coords: { x: 0.2, y: 0.2 },
  });
  assertEquals(pendingTimerCount(), 0);
  coordinator.pointerUp({
    pointerId: 2,
    domain: "local",
    surfaceId: surfaceB,
    sink: sinkB,
    coords: { x: 0.2, y: 0.2 },
  });

  assertEquals(desktopEvents, [
    { kind: "move", x: 0.4, y: 0.1 },
    { kind: "button", button: "left", pressed: true, x: 0.4, y: 0.1 },
    { kind: "move", x: 0.6, y: 0.2 },
    { kind: "move", x: 0.6, y: 0.2 },
    { kind: "button", button: "left", pressed: false, x: 0.6, y: 0.2 },
  ]);
});

Deno.test("DisplayDragCoordinator: isolates drags across different machines/domains", () => {
  const { coordinator, fireAllTimers } = createTestHarness();
  const localEvents: DisplayMouseLogicEvent[] = [];
  const peerEvents: DisplayMouseLogicEvent[] = [];
  const surfaceLocal = Symbol("local");
  const surfacePeer = Symbol("peer");
  const sinkLocal = croppedSink(localEvents, { x: 0, y: 0, width: 1, height: 1 });
  const sinkPeer = croppedSink(peerEvents, { x: 0, y: 0, width: 1, height: 1 });

  coordinator.pointerDown({
    pointerId: 3,
    nativeButton: 0,
    button: "left",
    domain: "local",
    surfaceId: surfaceLocal,
    sink: sinkLocal,
    coords: { x: 0.5, y: 0.5 },
  });
  fireAllTimers();

  // Sweeping over another machine's display must not inject into that machine.
  assertEquals(
    coordinator.pointerMove({
      pointerId: 3,
      domain: "peer-actor-2",
      surfaceId: surfacePeer,
      sink: sinkPeer,
      coords: { x: 0.1, y: 0.1 },
    }),
    "handled",
  );
  // Releasing over the other machine releases the local drag without touching the peer.
  assertEquals(
    coordinator.pointerUp({
      pointerId: 3,
      domain: "peer-actor-2",
      surfaceId: surfacePeer,
      sink: sinkPeer,
      coords: { x: 0.1, y: 0.1 },
    }),
    true,
  );

  assertEquals(peerEvents, []);
  assertEquals(localEvents.at(-1), {
    kind: "button",
    button: "left",
    pressed: false,
    x: 0.5,
    y: 0.5,
  });
});

Deno.test("DisplayDragCoordinator: releasing in empty space or via reconcile never leaves button stuck", () => {
  const { coordinator, fireAllTimers } = createTestHarness();
  const events: DisplayMouseLogicEvent[] = [];
  const surfaceA = Symbol("A");
  const sinkA = croppedSink(events, { x: 0, y: 0, width: 1, height: 1 });

  coordinator.pointerDown({
    pointerId: 4,
    nativeButton: 0,
    button: "left",
    domain: "local",
    surfaceId: surfaceA,
    sink: sinkA,
    coords: { x: 0.3, y: 0.3 },
  });
  fireAllTimers();

  // Release in empty space.
  assertEquals(coordinator.releasePointer(4), true);
  assertEquals(coordinator.hasActiveDrag(), false);
  assertEquals(events.at(-1), {
    kind: "button",
    button: "left",
    pressed: false,
    x: 0.3,
    y: 0.3,
  });

  // Start another drag and test reconcilePointers fallback.
  coordinator.pointerDown({
    pointerId: 5,
    nativeButton: 2,
    button: "right",
    domain: "local",
    surfaceId: surfaceA,
    sink: sinkA,
    coords: { x: 0.6, y: 0.6 },
  });
  fireAllTimers();
  coordinator.reconcilePointers((id, btn) => !(id === 5 && btn === 2));
  assertEquals(coordinator.hasActiveDrag(), false);
  assertEquals(events.at(-1), {
    kind: "button",
    button: "right",
    pressed: false,
    x: 0.6,
    y: 0.6,
  });
});

Deno.test("DisplayDragCoordinator: unmounting display A after crossing to display B preserves drag", () => {
  const { coordinator, fireAllTimers } = createTestHarness();
  const events: DisplayMouseLogicEvent[] = [];
  const surfaceA = Symbol("A");
  const surfaceB = Symbol("B");
  const sinkA = croppedSink(events, { x: 0, y: 0, width: 0.5, height: 1 });
  const sinkB = croppedSink(events, { x: 0.5, y: 0, width: 0.5, height: 1 });

  coordinator.pointerDown({
    pointerId: 9,
    nativeButton: 0,
    button: "left",
    domain: "local",
    surfaceId: surfaceA,
    sink: sinkA,
    coords: { x: 0.5, y: 0.5 },
  });
  fireAllTimers();
  coordinator.pointerMove({
    pointerId: 9,
    domain: "local",
    surfaceId: surfaceB,
    sink: sinkB,
    coords: { x: 0.5, y: 0.5 },
  });

  // Display A unmounts while drag is now on Display B -> drag continues!
  coordinator.releaseSurface(surfaceA);
  assertEquals(coordinator.hasActiveDrag(), true);

  // Display B unmounts -> drag releases cleanly.
  coordinator.releaseSurface(surfaceB);
  assertEquals(coordinator.hasActiveDrag(), false);
  assertEquals(events.at(-1), {
    kind: "button",
    button: "left",
    pressed: false,
    x: 0.75,
    y: 0.5,
  });
});
