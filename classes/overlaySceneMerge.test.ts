import { assertEquals, assertStrictEquals } from "@std/assert";
import type { ExtractionResult } from "../submodules/raythree/src/ir.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";
import {
  DEFAULT_OVERLAY_SOURCE_ID,
  mergeOverlayScenes,
  OverlaySceneMultiplexer,
} from "./overlaySceneMerge.ts";

function makeExtraction(tag: string): ExtractionResult {
  return {
    assets: {
      geometries: [{
        id: 1,
        topology: "triangles",
        revision: 1,
        attributes: {},
        bounds: { center: [0.5, 0.5, 0], radius: 0.71, min: [0, 0, 0], max: [1, 1, 0] },
      }],
      materials: [{
        id: 2,
        revision: 1,
        kind: "unlit",
        baseColor: [1, 1, 1, 1],
        opacity: 1,
        textures: [{ slot: "map", textureId: 3 }],
        uniforms: {},
        state: {
          transparent: false,
          depthWrite: true,
          depthTest: true,
          colorWrite: true,
          cullMode: "back",
          blendMode: "opaque",
          wireframe: false,
        },
        debugLabel: tag,
      }],
      textures: [{
        id: 3,
        revision: 1,
        width: 2,
        height: 2,
        format: "rgba8",
        colorSpace: "srgb",
        flipY: false,
        wrapS: 0,
        wrapT: 0,
        generateMipmaps: false,
      }],
    },
    frame: {
      camera: {
        type: "perspective",
        viewMatrix: new Float32Array(16),
        projectionMatrix: new Float32Array(16),
        worldMatrix: new Float32Array(16),
        position: [0, 0, 0],
        near: 0.05,
        far: 100,
      },
      lights: [{
        id: 4,
        type: "ambient",
        color: [1, 1, 1],
        intensity: 1,
      }],
      instances: [{
        kind: "mesh",
        nodeId: 5,
        geometryId: 1,
        materialId: 2,
        worldMatrix: new Float64Array(16),
        normalMatrix: new Float64Array(9),
        renderOrder: 0,
        layerMask: 1,
        transparent: false,
        receiveShadow: false,
        castShadow: false,
      }],
    },
    warnings: [],
  };
}

function makePayload(
  tag: string,
  opts?: { sourceId?: string; ackTarget?: string; sequence?: number; epoch?: string },
): WebXRRaythreeRenderPayload {
  const eye = makeExtraction(tag);
  return {
    delivery: {
      epoch: opts?.epoch ?? `epoch-${tag}`,
      stream: `stream-${tag}`,
      sequence: opts?.sequence ?? 1,
      assetVersion: 1,
      ...(opts?.sourceId ? { sourceId: opts.sourceId } : {}),
      ...(opts?.ackTarget ? { ackTarget: opts.ackTarget } : {}),
    },
    frame: {
      frameCount: opts?.sequence ?? 1,
      eyeWidth: 1024,
      eyeHeight: 1024,
      outputWidth: 2048,
      outputHeight: 1024,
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
      panels: [
        {
          worldMatrix: new Float32Array(16),
          data: new Float32Array(16),
          clipping: new Float32Array(16),
          instanceIndex: 0,
          renderOrder: 0,
          depthTest: false,
          depthWrite: false,
          rootIndex: 0,
        },
        {
          worldMatrix: new Float32Array(16),
          data: new Float32Array(16),
          clipping: new Float32Array(16),
          instanceIndex: 1,
          renderOrder: 1,
          depthTest: false,
          depthWrite: false,
          rootIndex: 1,
        },
      ],
      texts: [
        {
          worldMatrix: new Float32Array(16),
          text: tag,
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
            id: 7,
            revision: 1,
          },
        },
      ],
      images: [
        {
          texture: "wallpaper",
          width: 100,
          height: 100,
          worldMatrix: new Float32Array(16),
          renderOrder: 0,
          rootIndex: 0,
        },
      ],
      surfaces: [
        {
          surfaceId: "panel-a",
          rootIndex: 0,
          worldMatrix: new Float32Array(16),
          pixelWidth: 200,
          pixelHeight: 100,
          contentRevision: 1,
          depthPanelIndex: 1,
        },
      ],
    },
  };
}

Deno.test("mergeOverlayScenes returns single webxr payload verbatim (zero-copy fast path)", () => {
  const payload = makePayload("webxr");
  const merged = mergeOverlayScenes([
    { sourceId: DEFAULT_OVERLAY_SOURCE_ID, slotIndex: 0, payload },
  ]);
  assertStrictEquals(merged, payload);
});

Deno.test("mergeOverlayScenes offsets secondary numeric IDs and namespaces surfaces/roots/depthPanelIndex", () => {
  const webxr = makePayload("webxr");
  const settings = makePayload("settings", { sourceId: "settings" });

  // Pass in reverse order to verify "webxr" is always ordered first.
  const merged = mergeOverlayScenes([
    { sourceId: "settings", slotIndex: 1, payload: settings },
    { sourceId: DEFAULT_OVERLAY_SOURCE_ID, slotIndex: 0, payload: webxr },
  ]);

  // Shared-eye invariant preserved.
  assertStrictEquals(merged.leftEye, merged.rightEye);

  // Primary keeps bare IDs; secondary is offset by slotIndex * 1_000_000.
  assertEquals(merged.leftEye.assets.geometries.map((g) => g.id), [1, 1_000_001]);
  assertEquals(merged.leftEye.assets.materials.map((m) => m.id), [2, 1_000_002]);
  assertEquals(merged.leftEye.assets.materials[1]!.textures[0]!.textureId, 1_000_003);
  assertEquals(merged.leftEye.assets.textures.map((t) => t.id), [3, 1_000_003]);
  assertEquals(
    merged.leftEye.frame.instances.map((i) => [i.nodeId, i.geometryId, i.materialId]),
    [
      [5, 1, 2],
      [1_000_005, 1_000_001, 1_000_002],
    ],
  );
  assertEquals(merged.leftEye.frame.lights.map((l) => l.id), [4, 1_000_004]);

  // UI panels: webxr had rootIndex 0,1 -> settings starts at rootOffset 2.
  assertEquals(merged.ui.panels.map((p) => p.rootIndex), [0, 1, 2, 3]);
  assertEquals(merged.ui.images.map((img) => img.rootIndex), [0, 2]);

  // Texts: rootIndex remapped and secondary text.geometry.id offset by 1_000_000.
  assertEquals(merged.ui.texts.map((t) => t.rootIndex), [0, 2]);
  assertEquals(merged.ui.texts.map((t) => t.geometry?.id), [7, 1_000_007]);

  // Surfaces: surfaceId prefixed and depthPanelIndex offset by webxr's 2 panels.
  assertEquals(
    merged.ui.surfaces?.map((s) => ({
      id: s.surfaceId,
      root: s.rootIndex,
      depthPanel: s.depthPanelIndex,
    })),
    [
      { id: "panel-a", root: 0, depthPanel: 1 },
      { id: "settings:panel-a", root: 2, depthPanel: 3 },
    ],
  );
});

Deno.test("OverlaySceneMultiplexer isolates per-source delivery, ackTarget, and removeSource", () => {
  const mux = new OverlaySceneMultiplexer();
  const webxr1 = makePayload("webxr", { sequence: 1, ackTarget: "actor-webxr" });
  const settings1 = makePayload("settings", {
    sourceId: "settings",
    sequence: 1,
    ackTarget: "actor-settings",
  });

  const r1 = mux.receiveScene(webxr1);
  assertEquals(r1.accepted, true);
  assertEquals(r1.ackTarget, "actor-webxr");

  // Single source: zero-copy fast path (UI snapshot is passed through untouched).
  const cur1 = mux.current();
  assertStrictEquals(cur1?.payload.ui, webxr1.ui);
  mux.markAdopted(cur1!);

  // Add second source with independent sequence/ackTarget.
  const r2 = mux.receiveScene(settings1);
  assertEquals(r2.accepted, true);
  assertEquals(r2.sourceId, "settings");
  assertEquals(r2.ackTarget, "actor-settings");

  // Duplicate sequence on settings is rejected without affecting webxr.
  const r2Dup = mux.receiveScene(settings1);
  assertEquals(r2Dup.accepted, false);

  const cur2 = mux.current()!;
  assertEquals(cur2.payload.ui.surfaces?.map((s) => s.surfaceId), ["panel-a", "settings:panel-a"]);
  assertEquals(cur2.adopted.length, 2);
  mux.markAdopted(cur2);

  // Removing secondary source reverts cleanly to single-source fast path.
  assertEquals(mux.removeSource("settings"), true);
  assertEquals(mux.sourceIds(), ["webxr"]);
  const cur3 = mux.current();
  assertStrictEquals(cur3?.payload.ui, webxr1.ui);
});
