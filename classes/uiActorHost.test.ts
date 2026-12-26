import { assert, assertEquals } from "@std/assert";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";
import type { OverlayScenePacket } from "./overlaySceneWire.ts";
import { OverlaySceneMultiplexer } from "./overlaySceneMerge.ts";
import { FocusButtonGate, UiActorHost } from "./uiActorHost.ts";

function makeDummyPayload(frameCount: number): WebXRRaythreeRenderPayload {
  const eye = {
    assets: { geometries: [], materials: [], textures: [] },
    frame: {
      camera: {
        type: "perspective" as const,
        viewMatrix: new Float32Array(16),
        projectionMatrix: new Float32Array(16),
        worldMatrix: new Float32Array(16),
        position: [0, 0, 0] as [number, number, number],
        near: 0.05,
        far: 100,
      },
      lights: [],
      instances: [],
    },
    warnings: [],
  };
  return {
    frame: {
      frameCount,
      eyeWidth: 512,
      eyeHeight: 512,
      outputWidth: 1024,
      outputHeight: 512,
      leftEyeViewMatrix: new Float32Array(16),
      leftEyeProjectionMatrix: new Float32Array(16),
      rightEyeViewMatrix: new Float32Array(16),
      rightEyeProjectionMatrix: new Float32Array(16),
      viewerPosition: new Float32Array(3),
      viewerQuaternion: new Float32Array(4),
      leftEyePosition: new Float32Array(3),
      leftEyeQuaternion: new Float32Array(4),
      rightEyePosition: new Float32Array(3),
      rightEyeQuaternion: new Float32Array(4),
      lookRotation: new Float32Array(16),
      halfFovInRadians: 0.9,
      ipdMeters: 0.064,
    },
    background: [0, 0, 0, 0],
    leftEye: eye,
    rightEye: eye,
    ui: {
      panels: [],
      texts: [],
      images: [],
      surfaces: [
        {
          surfaceId: "settings-window",
          rootIndex: 0,
          worldMatrix: new Float32Array(16),
          pixelWidth: 1040,
          pixelHeight: 656,
          contentRevision: frameCount,
        },
      ],
    },
  };
}

Deno.test("UiActorHost sleeps at 0 Hz when idle, wakes on RAYFOCUS, and round-trips through OverlaySceneMultiplexer", () => {
  const sent: OverlayScenePacket[] = [];
  let springs = 0;
  let frame = 0;

  const host = new UiActorHost({
    sourceId: "settings",
    ackTarget: "actor-settings-1",
    stepAndExtract: () => makeDummyPayload(++frame),
    getActiveSpringCount: () => springs,
    sendPacket: (p) => sent.push(p),
  });

  // Starts completely asleep (0 Hz).
  assertEquals(host.isActive(), false);
  assertEquals(host.isSleeping(), true);

  // Tick once synchronously -> emits packet tagged with sourceId + ackTarget.
  assertEquals(host.tickOnce(100), true);
  assertEquals(sent.length, 1);
  assertEquals(sent[0]!.sourceId, "settings");
  assertEquals(sent[0]!.ackTarget, "actor-settings-1");

  // Second tick before ACK is coalesced by credit backpressure.
  assertEquals(host.tickOnce(111), false);
  assertEquals(sent.length, 1);

  // Feed packet into OverlaySceneMultiplexer and return its ACK to UiActorHost.
  const mux = new OverlaySceneMultiplexer();
  const { result } = mux.receivePacket(sent[0]!);
  assertEquals(result.accepted, true);
  assertEquals(result.sourceId, "settings");
  assertEquals(result.ackTarget, "actor-settings-1");

  // Stop timer before handleAck/handleRayFocus checks so test stays synchronous & deterministic.
  host.handleAck(result.delivery);
  // Active because pendingCoalesced woke it for 1 frame; stop cleanly after checking.
  assertEquals(host.isActive(), true);

  // Active springs keep the host awake until they settle.
  springs = 2;
  assertEquals(host.tickOnce(122), true);
  assertEquals(sent.length, 2);
  assertEquals(host.isActive(), true);

  springs = 0;
  host.stop();
  assertEquals(host.isActive(), false);
});

Deno.test("UiActorHost resetTransport(false) sends full UI glyph baseline after removeSource + reopen", () => {
  const sent: OverlayScenePacket[] = [];
  let frame = 0;
  const host = new UiActorHost({
    sourceId: "settings",
    ackTarget: "actor-settings-2",
    stepAndExtract: () => {
      const p = makeDummyPayload(++frame);
      p.ui.texts = [{
        worldMatrix: new Float32Array(16),
        text: "Settings",
        color: [1, 1, 1, 1],
        fontSize: 16,
        align: "left",
        anchorX: "left",
        rootIndex: 0,
        bounds: { minX: 0, maxX: 1, minY: 0, maxY: 1 },
        geometry: {
          positions: new Float32Array(8),
          uvs: new Float32Array(8),
          indices: new Uint16Array(6),
          version: 1,
          id: 1,
          revision: 1,
        },
      }];
      return p;
    },
    sendPacket: (p) => sent.push(p),
  });

  const mux = new OverlaySceneMultiplexer();
  // First open: sends baseline geometry 1:1 and gets ACKed.
  assertEquals(host.tickOnce(100), true);
  const r1 = mux.receivePacket(sent[0]!);
  assertEquals(r1.result.accepted, true);
  host.handleAck(r1.result.delivery);

  // Close: removeSource drops decoder cache, resetTransport(false) resets encoder without waking.
  assertEquals(mux.removeSource("settings"), true);
  host.resetTransport(false);
  assertEquals(host.isSleeping(), true);

  // Reopen: fresh packet must include UI geometry 1:1 and decode cleanly without Missing UI geometry.
  assertEquals(host.tickOnce(200), true);
  const r2 = mux.receivePacket(sent[1]!);
  assertEquals(r2.result.accepted, true);
  assertEquals(mux.current()?.payload.ui.texts[0]?.text, "Settings");
  host.stop();
});

Deno.test("FocusButtonGate ignores a squeeze already held when focus arrives until it is pressed again", () => {
  const gate = new FocusButtonGate();
  gate.focus();
  // The squeeze grabbed a display before the ray swept onto this actor.
  assertEquals(gate.filter(false, true), { trigger: false, squeeze: false });
  assertEquals(gate.filter(true, true), { trigger: true, squeeze: false });
  assertEquals(gate.filter(true, false), { trigger: true, squeeze: false });
  assertEquals(gate.filter(false, true), { trigger: false, squeeze: true });
  // A press that starts while focused counts right away.
  gate.focus();
  assertEquals(gate.filter(false, false), { trigger: false, squeeze: false });
  assertEquals(gate.filter(false, true), { trigger: false, squeeze: true });
});

Deno.test("a wake from inside a tick waits for the next interval", async () => {
  let ticks = 0;
  const host = new UiActorHost({
    sourceId: "app",
    ackTarget: "app@1",
    activeIntervalMs: 20,
    stepAndExtract: () => {
      ticks++;
      host.wake(2);
      return null;
    },
    sendPacket: () => {},
  });
  host.wake();
  await new Promise((resolve) => setTimeout(resolve, 210));
  host.stop();
  assert(ticks >= 5 && ticks <= 12, `${ticks} ticks in 210 ms`);
});
