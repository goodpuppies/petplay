/**
 * Multi-source Raythree IR multiplexer and merger for decoupled overlay presenters.
 *
 * Lets `overlayRenderOwner` (and future multi-source consumers) receive independent
 * `WebXRRaythreeRenderPayload` streams keyed by `sourceId` (e.g. `"webxr"`, `"settings"`,
 * `"chrome"`), each with its own `OverlaySceneInbox`, `OverlaySceneWireDecoder`, and
 * `WEBXRVIEWFRAMEACK` target.
 *
 * Fast path: when only the default `"webxr"` source is present, `mergeOverlayScenes` returns
 * its payload directly with zero copying or allocation.
 */
import type {
  AssetBatch,
  ExtractionResult,
  InstancedRenderInstance,
  LightFrame,
  MaterialAsset,
  RenderInstance,
} from "../submodules/raythree/src/ir.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";
import type {
  WebXRRaythreeUiImageSnapshot,
  WebXRRaythreeUiPanelSnapshot,
  WebXRRaythreeUiSnapshot,
  WebXRRaythreeUiSurfaceSnapshot,
  WebXRRaythreeUiTextSnapshot,
} from "./webxrRaythreeUi.ts";
import {
  OverlaySceneInbox,
  type SceneDelivery,
} from "./overlaySceneDelivery.ts";
import {
  type OverlayScenePacket,
  OverlaySceneWireDecoder,
} from "./overlaySceneWire.ts";

type AdoptedOverlayScene = NonNullable<ReturnType<OverlaySceneInbox["current"]>>;
type DecodedOverlayScene = ReturnType<OverlaySceneWireDecoder["decode"]>;

export const DEFAULT_OVERLAY_SOURCE_ID = "webxr";

/** Numeric stride separating numeric IDs (assets, nodes, text geometries) across workers. */
const SOURCE_ID_STRIDE = 1_000_000;

export type OverlaySceneSourceEntry = {
  sourceId: string;
  /** Stable slot index (>= 0) used to offset numeric IDs (assets, nodes, text geometries). */
  slotIndex: number;
  payload: WebXRRaythreeRenderPayload;
};

function prefixId(sourceId: string, id: string): string {
  return `${sourceId}:${id}`;
}

function namespaceExtraction(
  idOffset: number,
  extraction: ExtractionResult,
): ExtractionResult {
  const assets: AssetBatch = {
    geometries: extraction.assets.geometries.map((g) => ({
      ...g,
      id: g.id + idOffset,
    })),
    materials: extraction.assets.materials.map((m): MaterialAsset => ({
      ...m,
      id: m.id + idOffset,
      textures: m.textures.length > 0
        ? m.textures.map((t) => ({ ...t, textureId: t.textureId + idOffset }))
        : m.textures,
    })),
    textures: extraction.assets.textures.map((t) => ({
      ...t,
      id: t.id + idOffset,
    })),
  };

  const lights: LightFrame[] = extraction.frame.lights.map((l) => ({
    ...l,
    id: l.id + idOffset,
  }));

  const instances: Array<RenderInstance | InstancedRenderInstance> = extraction.frame.instances.map(
    (inst) => ({
      ...inst,
      nodeId: inst.nodeId + idOffset,
      geometryId: inst.geometryId + idOffset,
      materialId: inst.materialId + idOffset,
    }),
  );

  return {
    assets,
    frame: {
      camera: extraction.frame.camera,
      lights,
      instances,
    },
    warnings: extraction.warnings,
  };
}

function mergeExtractions(
  entries: readonly { sourceId: string; slotIndex: number; extraction: ExtractionResult }[],
): ExtractionResult {
  const geometries: AssetBatch["geometries"] = [];
  const materials: AssetBatch["materials"] = [];
  const textures: AssetBatch["textures"] = [];
  const lights: LightFrame[] = [];
  const instances: Array<RenderInstance | InstancedRenderInstance> = [];
  const warnings: ExtractionResult["warnings"] = [];

  for (let i = 0; i < entries.length; i++) {
    const { sourceId, slotIndex, extraction } = entries[i]!;
    const idOffset = sourceId === DEFAULT_OVERLAY_SOURCE_ID ? 0 : slotIndex * SOURCE_ID_STRIDE;
    const resolved = idOffset === 0 ? extraction : namespaceExtraction(idOffset, extraction);
    for (let j = 0; j < resolved.assets.geometries.length; j++) {
      geometries.push(resolved.assets.geometries[j]!);
    }
    for (let j = 0; j < resolved.assets.materials.length; j++) {
      materials.push(resolved.assets.materials[j]!);
    }
    for (let j = 0; j < resolved.assets.textures.length; j++) {
      textures.push(resolved.assets.textures[j]!);
    }
    for (let j = 0; j < resolved.frame.lights.length; j++) {
      lights.push(resolved.frame.lights[j]!);
    }
    for (let j = 0; j < resolved.frame.instances.length; j++) {
      instances.push(resolved.frame.instances[j]!);
    }
    for (let j = 0; j < resolved.warnings.length; j++) {
      warnings.push(resolved.warnings[j]!);
    }
  }

  return {
    assets: { geometries, materials, textures },
    frame: {
      camera: entries[0]!.extraction.frame.camera,
      lights,
      instances,
    },
    warnings,
  };
}

function maxRootIndexInUi(ui: WebXRRaythreeUiSnapshot): number {
  let max = -1;
  for (let i = 0; i < ui.panels.length; i++) {
    if (ui.panels[i]!.rootIndex > max) max = ui.panels[i]!.rootIndex;
  }
  for (let i = 0; i < ui.texts.length; i++) {
    if (ui.texts[i]!.rootIndex > max) max = ui.texts[i]!.rootIndex;
  }
  for (let i = 0; i < ui.images.length; i++) {
    if (ui.images[i]!.rootIndex > max) max = ui.images[i]!.rootIndex;
  }
  if (ui.surfaces) {
    for (let i = 0; i < ui.surfaces.length; i++) {
      if (ui.surfaces[i]!.rootIndex > max) max = ui.surfaces[i]!.rootIndex;
    }
  }
  return max;
}

/**
 * Merges one or more source payloads into a single `WebXRRaythreeRenderPayload`.
 *
 * - Single `"webxr"` source: returns `entries[0].payload` verbatim (zero allocations).
 * - Multiple sources: orders `"webxr"` first (preserving its bare asset/surface/root IDs),
 *   namespaces secondary sources' asset IDs, `surfaceId`s, `rootIndex`es, `depthPanelIndex`es,
 *   and `text.geometry.id`s so independent workers can never collide.
 */
export function mergeOverlayScenes(
  entries: readonly OverlaySceneSourceEntry[],
): WebXRRaythreeRenderPayload {
  if (entries.length === 0) {
    throw new Error("mergeOverlayScenes requires at least one source entry");
  }
  if (entries.length === 1 && entries[0]!.sourceId === DEFAULT_OVERLAY_SOURCE_ID) {
    return entries[0]!.payload;
  }

  // Keep the primary "webxr" source first so its camera, delivery metadata, and bare IDs lead.
  const ordered = entries.length === 1
    ? entries
    : [...entries].sort((a, b) => {
      if (a.sourceId === DEFAULT_OVERLAY_SOURCE_ID) return -1;
      if (b.sourceId === DEFAULT_OVERLAY_SOURCE_ID) return 1;
      return a.slotIndex - b.slotIndex;
    });

  const primary = ordered[0]!.payload;
  const allSharedEyes = ordered.every((e) => e.payload.leftEye === e.payload.rightEye);
  const leftEye = mergeExtractions(
    ordered.map((e) => ({
      sourceId: e.sourceId,
      slotIndex: e.slotIndex,
      extraction: e.payload.leftEye,
    })),
  );
  const rightEye = allSharedEyes
    ? leftEye
    : mergeExtractions(
      ordered.map((e) => ({
        sourceId: e.sourceId,
        slotIndex: e.slotIndex,
        extraction: e.payload.rightEye,
      })),
    );

  const panels: WebXRRaythreeUiPanelSnapshot[] = [];
  const texts: WebXRRaythreeUiTextSnapshot[] = [];
  const images: WebXRRaythreeUiImageSnapshot[] = [];
  const surfaces: WebXRRaythreeUiSurfaceSnapshot[] = [];
  let textRendering = primary.ui.textRendering;

  let rootOffset = 0;
  for (let i = 0; i < ordered.length; i++) {
    const entry = ordered[i]!;
    const ui = entry.payload.ui;
    if (!textRendering && ui.textRendering) textRendering = ui.textRendering;
    const isPrimary = entry.sourceId === DEFAULT_OVERLAY_SOURCE_ID;
    const panelOffset = panels.length;
    const geoIdOffset = isPrimary ? 0 : entry.slotIndex * SOURCE_ID_STRIDE;

    for (let j = 0; j < ui.panels.length; j++) {
      const p = ui.panels[j]!;
      panels.push(
        rootOffset === 0 ? p : { ...p, rootIndex: p.rootIndex >= 0 ? p.rootIndex + rootOffset : p.rootIndex },
      );
    }

    for (let j = 0; j < ui.texts.length; j++) {
      const t = ui.texts[j]!;
      const nextRoot = t.rootIndex >= 0 ? t.rootIndex + rootOffset : t.rootIndex;
      const needGeoRemap = geoIdOffset !== 0 && t.geometry?.id != null;
      if (nextRoot === t.rootIndex && !needGeoRemap) {
        texts.push(t);
      } else {
        texts.push({
          ...t,
          rootIndex: nextRoot,
          ...(needGeoRemap
            ? { geometry: { ...t.geometry!, id: t.geometry!.id! + geoIdOffset } }
            : {}),
        });
      }
    }

    for (let j = 0; j < ui.images.length; j++) {
      const img = ui.images[j]!;
      images.push(
        rootOffset === 0
          ? img
          : { ...img, rootIndex: img.rootIndex >= 0 ? img.rootIndex + rootOffset : img.rootIndex },
      );
    }

    if (ui.surfaces) {
      for (let j = 0; j < ui.surfaces.length; j++) {
        const s = ui.surfaces[j]!;
        const surfaceId = isPrimary ? s.surfaceId : prefixId(entry.sourceId, s.surfaceId);
        const nextRoot = s.rootIndex >= 0 ? s.rootIndex + rootOffset : s.rootIndex;
        const depthPanelIndex = s.depthPanelIndex !== undefined
          ? s.depthPanelIndex + panelOffset
          : undefined;
        if (
          surfaceId === s.surfaceId && nextRoot === s.rootIndex &&
          depthPanelIndex === s.depthPanelIndex
        ) {
          surfaces.push(s);
        } else {
          surfaces.push({
            ...s,
            surfaceId,
            rootIndex: nextRoot,
            ...(depthPanelIndex !== undefined ? { depthPanelIndex } : {}),
          });
        }
      }
    }

    const maxRoot = maxRootIndexInUi(ui);
    if (maxRoot >= 0) rootOffset += maxRoot + 1;
  }

  return {
    ...primary,
    leftEye,
    rightEye,
    ui: {
      ...(textRendering ? { textRendering } : {}),
      panels,
      texts,
      images,
      ...(surfaces.length > 0 ? { surfaces } : {}),
    },
  };
}

type SourceSlot = {
  sourceId: string;
  slotIndex: number;
  inbox: OverlaySceneInbox;
  decoder: OverlaySceneWireDecoder;
  receivedStream: string | null;
  receivedSequence: number;
  ackTarget: string | null;
  lastReceivedAt: number;
};

export type MultiplexedAdoptedScene = {
  payload: WebXRRaythreeRenderPayload;
  /** Combined asset version across active sources (for native layer / cache invalidation). */
  assetVersion: number;
  /** Per-source adopted scenes to mark adopted once rendered. */
  adopted: Array<{ sourceId: string; scene: AdoptedOverlayScene }>;
  /** Combined epoch key across active sources; changing it signals asset cache reset. */
  epochKey: string;
};

export type MultiplexReceiveResult = {
  accepted: boolean;
  sourceId: string;
  ackTarget: string | null;
  delivery?: SceneDelivery;
  stale?: boolean;
};

/**
 * Manages per-source `OverlaySceneInbox` + `OverlaySceneWireDecoder` slots and produces
 * merged `WebXRRaythreeRenderPayload` snapshots for the render loop.
 */
export class OverlaySceneMultiplexer {
  private readonly slots = new Map<string, SourceSlot>();
  private readonly ids = new Set<string>();
  private nextSlotIndex = 1;
  private cachedMerged: {
    scenes: AdoptedOverlayScene[];
    result: MultiplexedAdoptedScene;
  } | null = null;

  private ensureSlot(sourceId: string, ackTarget?: string | null): SourceSlot {
    let slot = this.slots.get(sourceId);
    if (!slot) {
      slot = {
        sourceId,
        slotIndex: sourceId === DEFAULT_OVERLAY_SOURCE_ID ? 0 : this.nextSlotIndex++,
        inbox: new OverlaySceneInbox(),
        decoder: new OverlaySceneWireDecoder(),
        receivedStream: null,
        receivedSequence: 0,
        ackTarget: ackTarget ?? null,
        lastReceivedAt: 0,
      };
      this.slots.set(sourceId, slot);
      this.ids.add(sourceId);
    } else if (ackTarget) {
      slot.ackTarget = ackTarget;
    }
    return slot;
  }

  receivePacket(
    packet: OverlayScenePacket,
    defaultAckTarget?: string | null,
  ): { result: MultiplexReceiveResult; decoded: DecodedOverlayScene } {
    const sourceId = packet.sourceId ?? DEFAULT_OVERLAY_SOURCE_ID;
    const slot = this.ensureSlot(sourceId, packet.ackTarget ?? defaultAckTarget);
    const decoded = slot.decoder.decode(packet);
    if (decoded.stale) {
      return {
        decoded,
        result: {
          accepted: false,
          stale: true,
          sourceId,
          ackTarget: slot.ackTarget,
          delivery: decoded.delivery,
        },
      };
    }
    const result = this.receiveScene(
      decoded.payload,
      sourceId,
      packet.ackTarget ?? decoded.payload.delivery?.ackTarget ?? defaultAckTarget,
    );
    return { decoded, result };
  }

  receiveScene(
    payload: WebXRRaythreeRenderPayload,
    explicitSourceId?: string,
    defaultAckTarget?: string | null,
  ): MultiplexReceiveResult {
    const sourceId = explicitSourceId ?? payload.delivery?.sourceId ?? DEFAULT_OVERLAY_SOURCE_ID;
    const ackTarget = payload.delivery?.ackTarget ?? defaultAckTarget ?? null;
    const slot = this.ensureSlot(sourceId, ackTarget);

    if (
      payload.delivery?.stream === slot.receivedStream &&
      payload.delivery.sequence <= slot.receivedSequence
    ) {
      return {
        accepted: false,
        sourceId,
        ackTarget: slot.ackTarget,
        delivery: payload.delivery,
      };
    }

    slot.inbox.receive(payload);
    slot.receivedStream = payload.delivery?.stream ?? null;
    slot.receivedSequence = payload.delivery?.sequence ?? 0;
    slot.lastReceivedAt = performance.now();

    return {
      accepted: true,
      sourceId,
      ackTarget: slot.ackTarget,
      delivery: payload.delivery,
    };
  }

  /** Removes a source (e.g. a closed/stopped secondary actor). Returns true if it existed. */
  removeSource(sourceId: string): boolean {
    this.cachedMerged = null;
    this.ids.delete(sourceId);
    return this.slots.delete(sourceId);
  }

  invalidateAdoptedAssets(): void {
    this.cachedMerged = null;
    for (const slot of this.slots.values()) {
      slot.inbox.invalidateAdoptedAssets();
    }
  }

  clear(): void {
    this.cachedMerged = null;
    this.slots.clear();
    this.ids.clear();
    this.nextSlotIndex = 1;
  }

  sourceIds(): string[] {
    return [...this.ids];
  }

  sourceIdSet(): ReadonlySet<string> {
    return this.ids;
  }

  ackTargetFor(sourceId: string): string | null {
    return this.slots.get(sourceId)?.ackTarget ?? null;
  }

  /** Returns the current merged scene across all sources that have delivered at least one frame. */
  current(): MultiplexedAdoptedScene | null {
    if (this.slots.size === 0) return null;

    // Fast path: single primary "webxr" source.
    if (this.slots.size === 1) {
      const only = this.slots.get(DEFAULT_OVERLAY_SOURCE_ID);
      if (only) {
        const scene = only.inbox.current();
        if (!scene) return null;
        return {
          payload: scene.payload,
          assetVersion: scene.assetVersion,
          adopted: [{ sourceId: only.sourceId, scene }],
          epochKey: scene.payload.delivery?.epoch ?? "",
        };
      }
    }

    const scenes: AdoptedOverlayScene[] = [];
    for (const slot of this.slots.values()) {
      const scene = slot.inbox.current();
      if (!scene) continue;
      scenes.push(scene);
    }
    if (scenes.length === 0) return null;

    if (
      this.cachedMerged &&
      this.cachedMerged.scenes.length === scenes.length &&
      this.cachedMerged.scenes.every((prev, i) => prev === scenes[i])
    ) {
      return this.cachedMerged.result;
    }

    const entries: OverlaySceneSourceEntry[] = [];
    const adopted: Array<{ sourceId: string; scene: AdoptedOverlayScene }> = [];
    const epochs: string[] = [];
    let assetVersion = 0;

    let idx = 0;
    for (const slot of this.slots.values()) {
      const scene = slot.inbox.current();
      if (!scene) continue;
      entries.push({
        sourceId: slot.sourceId,
        slotIndex: slot.slotIndex,
        payload: scene.payload,
      });
      adopted.push({ sourceId: slot.sourceId, scene });
      assetVersion += scene.assetVersion;
      if (scene.payload.delivery?.epoch) {
        epochs.push(`${slot.sourceId}=${scene.payload.delivery.epoch}`);
      }
      idx++;
    }
    if (idx === 0) return null;

    const result: MultiplexedAdoptedScene = {
      payload: mergeOverlayScenes(entries),
      assetVersion,
      adopted,
      epochKey: epochs.join("|"),
    };
    this.cachedMerged = { scenes, result };
    return result;
  }

  markAdopted(scene: MultiplexedAdoptedScene): void {
    for (let i = 0; i < scene.adopted.length; i++) {
      const item = scene.adopted[i]!;
      this.slots.get(item.sourceId)?.inbox.markAdopted(item.scene);
    }
  }
}
