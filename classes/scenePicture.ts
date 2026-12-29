/**
 * A picture of PetPlay's scene from any place, taken by whoever draws the headset's view
 * (`overlayRenderOwner.ts`, `openXrRenderOwner.ts`): only they have all of it, as the wrist menu and
 * the settings window come from actors of their own. The game is not in it.
 */
import * as THREE from "three";
import type { ExtractionResult } from "../submodules/raythree/src/ir.ts";
import type { PetplayRenderProps } from "./renderProps.ts";
import type { WebXROverlayRaylib } from "./webxrOverlayRaylib.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";

export type PictureCamera = {
  /** In scene space. */
  position: readonly [number, number, number];
  quaternion: readonly [number, number, number, number];
  /** Vertical, in degrees. */
  fovYDeg: number;
  width: number;
  height: number;
  /** What is behind the scene, 0 to 255. */
  background: readonly [number, number, number, number];
};
/** `path` gets the pixels: RGBA, the bottom row first. */
export type PictureRequest = PictureCamera & { path: string };
export type PictureResult =
  | { ok: true; width: number; height: number; desktops: "none" | "shown" | "missing" }
  | { ok: false; error: string };

const NEAR = 0.03;
const FAR = 500;
const MAX_SIDE = 4096;
/** A picture of a desktop waits this long for its pixels, which are not sent here all the time. */
const DESKTOP_WAIT_MS = 800;
/** {@link ScenePictures.prepare} holds for this long. */
const PREPARED_MS = 3000;

export function pictureMatrices(camera: PictureCamera) {
  const view = new THREE.Matrix4().compose(
    new THREE.Vector3(...camera.position),
    new THREE.Quaternion(...camera.quaternion).normalize(),
    new THREE.Vector3(1, 1, 1),
  ).invert();
  const lens = new THREE.PerspectiveCamera(camera.fovYDeg, camera.width / camera.height, NEAR, FAR);
  return {
    viewMatrix: new Float32Array(view.elements),
    projectionMatrix: new Float32Array(lens.projectionMatrix.elements),
  };
}

/** Without lasers, cursors, hands and what else is marked `hiddenInPictures`. */
export function forPicture(extraction: ExtractionResult): ExtractionResult {
  const instances = extraction.frame.instances.filter((instance) => {
    const props = instance.renderProps as PetplayRenderProps | undefined;
    return props?.overlayRole !== "pointer" && props?.hiddenInPictures !== true;
  });
  return { ...extraction, frame: { ...extraction.frame, instances } };
}

function showsDesktop(payload: WebXRRaythreeRenderPayload): boolean {
  return payload.leftEye.frame.instances.some((instance) =>
    (instance as { desktopSurface?: unknown }).desktopSurface != null
  );
}

function problemWith({ width, height, fovYDeg }: PictureCamera): string | null {
  const side = (value: number) => Number.isInteger(value) && value > 0 && value <= MAX_SIDE;
  if (!side(width) || !side(height)) return `bad picture size ${width}x${height}`;
  return fovYDeg > 0 && fovYDeg < 180 ? null : `bad field of view ${fovYDeg}`;
}

/** The pictures one renderer is asked for, taken from its render loop, where GL may be used. */
export class ScenePictures {
  private pending:
    | { request: PictureRequest; since: number; resolve: (result: PictureResult) => void }
    | null = null;
  private preparedUntil = 0;
  /** Desktop uploads when preparing began: more than these means its pixels are current. */
  private uploadsBefore: number | null = null;

  /** A picture is likely soon: has the desktop's pixels sent here meanwhile. */
  prepare(): boolean {
    this.preparedUntil = performance.now() + PREPARED_MS;
    return true;
  }

  take(request: PictureRequest): Promise<PictureResult> {
    const error = problemWith(request);
    if (error) return Promise.resolve({ ok: false, error });
    this.pending?.resolve({ ok: false, error: "another picture was asked for" });
    return new Promise((resolve) => {
      this.pending = { request, since: performance.now(), resolve };
    });
  }

  /** Once per frame, after `payload` has been drawn for the headset. */
  run(renderer: WebXROverlayRaylib, payload: WebXRRaythreeRenderPayload): void {
    const now = performance.now();
    if (!this.pending && now > this.preparedUntil) {
      this.uploadsBefore = null;
      return;
    }
    const desktop = showsDesktop(payload);
    let current = false;
    if (desktop) {
      const uploads = renderer.pollDesktopPixels();
      this.uploadsBefore ??= uploads;
      current = uploads > this.uploadsBefore;
    }
    const pending = this.pending;
    if (!pending) return;
    if (desktop && !current && now - pending.since < DESKTOP_WAIT_MS) return;
    this.pending = null;
    try {
      const { request } = pending;
      const { width, height, data } = renderer.renderPicture(payload, request, current);
      Deno.writeFileSync(request.path, data);
      const desktops = desktop ? (current ? "shown" : "missing") : "none";
      pending.resolve({ ok: true, width, height, desktops });
    } catch (error) {
      pending.resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
