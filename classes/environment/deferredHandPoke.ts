// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { Intersection, Pointer } from "@pmndrs/pointer-events";

/** A touch remains provisional until it returns out of the surface. No input is sent on entry. */
export class DeferredHandPoke {
  readonly diagnostics = {
    entered: 0, rejected: 0, confidenceCancelled: 0, invalidCancelled: 0,
    targetCancelled: 0, targetChanged: 0, committed: 0, pending: false,
    confidence: 0, signedDistance: 0, entrySide: 1,
  };
  private candidate: { hit: Intersection; side: number; qualified: boolean } | null = null;
  private blocked = false;
  private nextAllowedAt = 0;
  private lastOutside: { object: THREE.Object3D; side: number } | null = null;
  private plane = new THREE.Plane();
  private localNormal = new THREE.Vector3();
  private worldPoint = new THREE.Vector3();

  constructor(
    private pointer: Pointer,
    private down: Pointer["down"],
    private up: Pointer["up"],
  ) {}

  enter(now: number, confidence: number, valid: boolean): void {
    if (this.candidate || this.blocked || now < this.nextAllowedAt) return;
    const hit = this.pointer.getIntersection();
    if (!hit || hit.object.isVoidObject) return;
    if (!valid) { this.diagnostics.rejected++; this.blocked = true; return; }
    // A sampled entry can already have crossed the face. Use the preceding hover's
    // side, or the authored front face when contact jumped straight through the plane.
    const side = this.lastOutside?.object === hit.object ? this.lastOutside.side : 1;
    this.candidate = { hit, side, qualified: confidence >= 0.5 };
    this.diagnostics.entered++;
    this.diagnostics.pending = true;
    this.diagnostics.entrySide = side;
  }

  reset(): void {
    this.candidate = null; this.blocked = false; this.nextAllowedAt = 0;
    this.lastOutside = null; this.diagnostics.pending = false;
  }

  update(
    now: number,
    confidence: number,
    valid: boolean,
    tip: THREE.Vector3,
    scene: THREE.Object3D,
  ): void {
    this.diagnostics.pending = Boolean(this.candidate);
    this.diagnostics.confidence = confidence;
    const current = this.pointer.getIntersection();
    const clear = !current || current.object.isVoidObject || current.distance > 0.022;
    if (clear) this.blocked = false;
    const candidate = this.candidate;
    if (!candidate) {
      const normal = current?.normal ?? current?.face?.normal;
      if (valid && current && !current.object.isVoidObject && normal && current.distance > 0.012) {
        current.object.updateWorldMatrix(true, false);
        this.plane.setFromNormalAndCoplanarPoint(normal, current.localPoint).applyMatrix4(current.object.matrixWorld);
        this.lastOutside = {
          object: current.object,
          side: this.plane.distanceToPoint(current.pointerPosition) < 0 ? -1 : 1,
        };
      } else if (clear) this.lastOutside = null;
      return;
    }
    const { hit, side } = candidate;
    let ancestor: THREE.Object3D | null = hit.object;
    while (ancestor && ancestor.visible && ancestor !== scene) ancestor = ancestor.parent;
    if (!valid || (candidate.qualified && confidence < 0.35) || ancestor !== scene || !scene.visible) {
      if (!valid) this.diagnostics.invalidCancelled++;
      else if (confidence < 0.35) this.diagnostics.confidenceCancelled++;
      else this.diagnostics.targetCancelled++;
      this.candidate = null;
      this.diagnostics.pending = false;
      this.blocked = !clear;
      return;
    }
    // Contact begins provisionally even if its first sample is noisy. Require positive poke
    // evidence before committing, rather than permanently rejecting on that first frame.
    if (confidence >= 0.5) candidate.qualified = true;
    const normal = hit.normal ?? hit.face?.normal;
    let withdrew = false;
    if (normal) {
      hit.object.updateWorldMatrix(true, false);
      this.localNormal.copy(normal);
      this.plane.setFromNormalAndCoplanarPoint(this.localNormal, hit.localPoint).applyMatrix4(hit.object.matrixWorld);
      // Require actual outward motion, not missing tracking, a disabled pointer, or sliding off an edge.
      this.diagnostics.signedDistance = this.plane.distanceToPoint(tip);
      withdrew = side * this.diagnostics.signedDistance > 0.022;
    } else {
      withdrew = current?.object === hit.object && current.distance > 0.022;
    }
    if (current && !current.object.isVoidObject && current.object !== hit.object) {
      // Hover can switch between label/background layers during the same poke.
      // Keep the entry target, like pointer capture, without sending an early press.
      this.diagnostics.targetChanged++;
    }
    if (!withdrew) return;
    if (!candidate.qualified) {
      this.candidate = null;
      this.diagnostics.pending = false;
      this.diagnostics.rejected++;
      return;
    }
    this.candidate = null;
    this.diagnostics.pending = false;
    this.diagnostics.committed++;
    this.nextAllowedAt = now + 140;
    // Dispatch to the original target/UV, even when a fast withdrawal has left hover range.
    // Both edges occur on release, so desktop pointerdown handlers also see nothing on entry.
    this.worldPoint.copy(hit.localPoint).applyMatrix4(hit.object.matrixWorld);
    const saved = this.pointer.getIntersection();
    const enabled = this.pointer.getEnabled();
    this.pointer.setIntersection({ ...hit, point: this.worldPoint.clone(), pointOnFace: this.worldPoint.clone() });
    if (!enabled) this.pointer.setEnabled(true, { timeStamp: now }, false);
    try {
      this.down({ timeStamp: now, button: 0 });
      this.up({ timeStamp: now, button: 0 });
    } finally {
      // A down handler may capture the pointer or unmount its target. Never retain a synthetic hold.
      if (this.pointer.getButtonsDown().size) this.pointer.cancel({ timeStamp: now });
      if (!enabled) this.pointer.setEnabled(false, { timeStamp: now }, false);
      if (saved) this.pointer.setIntersection(saved);
    }
  }
}
