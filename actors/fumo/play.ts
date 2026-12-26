/**
 * What people do with the plush together, on top of its shared pose: touches everyone sees, throws
 * that fly and bounce, and catching what someone else threw.
 *
 * There is no channel of its own. The delegate already tells everyone where each person points
 * (`DisplayDelegate.pointer`: a place on the object and a name of 64 characters, kept for a second),
 * so the name carries counters: `who|touches|catches|flying`. A counter that went up is an event.
 * A thrown plush stays held by its thrower, who moves it until it lands or someone catches it.
 */
import * as THREE from "three";
import {
  type DisplayDelegate,
  type DisplayPose,
  type GrabResult,
  localParticipantName,
  setLocalParticipantName,
  type Vec3,
} from "@petplay/classes/sharedScene/displayDelegate.ts";

export type Touch = { by: string; mine: boolean; at: Vec3 };
type Counters = { touches: number; catches: number; flying: boolean };

const GRAVITY = 9.81;
/** Slower than this it is put down, not thrown (m/s). */
const THROW_SPEED = 1.2;
const MAX_SPEED = 14;
const MAX_SPIN = 14;
const BOUNCE = 0.55;
const STEP_MS = 14;
const MAX_FLIGHT_MS = 8000;
const VELOCITY_WINDOW_MS = 110;
const CATCH_WAIT_MS = 900;

export function encodeCounters(name: string, { touches, catches, flying }: Counters): string {
  return `${name.replaceAll("|", " ").slice(0, 32)}|${touches}|${catches}|${flying ? 1 : 0}`;
}
export function decodeCounters(label: string): Counters | null {
  const match = /\|(\d{1,9})\|(\d{1,9})\|([01])$/.exec(label);
  return match &&
    { touches: Number(match[1]), catches: Number(match[2]), flying: match[3] === "1" };
}

export type Flight = {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  orientation: THREE.Quaternion;
  /** Axis × rad/s. */
  spin: THREE.Vector3;
};

const upright = new THREE.Quaternion();
const turn = new THREE.Quaternion();
const axis = new THREE.Vector3();
const euler = new THREE.Euler();

/** One step of a throw over a floor; `rest` is the height of its centre when it stands. */
export function stepFlight(flight: Flight, dt: number, rest: number): boolean {
  const { position, velocity, orientation, spin } = flight;
  velocity.y -= GRAVITY * dt;
  position.addScaledVector(velocity, dt);
  const rate = spin.length();
  if (rate > 1e-3) {
    orientation.premultiply(turn.setFromAxisAngle(axis.copy(spin).divideScalar(rate), rate * dt))
      .normalize();
  }
  if (position.y > rest) return false;
  position.y = rest;
  velocity.y = Math.abs(velocity.y) * BOUNCE;
  velocity.x *= 0.7;
  velocity.z *= 0.7;
  spin.multiplyScalar(0.6);
  // It gets back on its feet a bit with every bounce.
  euler.setFromQuaternion(orientation, "YXZ");
  orientation.slerp(upright.setFromAxisAngle(axis.set(0, 1, 0), euler.y), 0.45);
  if (velocity.y > 0.7) return false;
  orientation.copy(upright);
  return true;
}

export class SharedPlay implements DisplayDelegate {
  private readonly mine: Counters = { touches: 0, catches: 0, flying: false };
  private readonly seen = new Map<string, Counters>();
  private readonly recent: { t: number; pose: DisplayPose }[] = [];
  private flight: ReturnType<typeof setInterval> | null = null;
  private flightPose: DisplayPose | null = null;
  private lastAt: Vec3 = [0, 0, 0];
  private readonly unsubscribe: () => void;

  constructor(
    private readonly inner: DisplayDelegate,
    private readonly options: {
      /** Height of the plush's centre above its feet, at scale 1. */
      halfHeight: number;
      /** The floor, in the pose's coordinates. */
      floor: () => number;
      onTouch: (touch: Touch) => void;
    },
  ) {
    this.unsubscribe = inner.subscribePointers(() => this.hear());
  }

  get actorId() {
    return this.inner.actorId;
  }
  get ownerActorId() {
    return this.inner.ownerActorId;
  }
  get ready() {
    return this.inner.ready;
  }

  touch(at: Vec3): void {
    this.mine.touches++;
    this.tell(at);
    this.options.onTouch({ by: this.actorId, mine: true, at });
  }

  /** Whether this user has it in their hand. */
  inMyHand(): boolean {
    return !this.mine.flying && this.inner.snapshot().grab?.holder === this.actorId;
  }

  private tell(at: Vec3 = this.lastAt): void {
    this.lastAt = at;
    // The delegate sends this worker's participant name, which grabs use too.
    const name = localParticipantName();
    setLocalParticipantName(encodeCounters(name, this.mine));
    try {
      this.inner.pointer(at);
    } finally {
      setLocalParticipantName(name);
    }
  }

  private hear(): void {
    for (const { id, name, at } of this.inner.pointers()) {
      const now = decodeCounters(name);
      if (!now) continue;
      const before = this.seen.get(id) ?? { touches: 0, catches: 0, flying: false };
      this.seen.set(id, now);
      if (now.touches > before.touches) this.options.onTouch({ by: id, mine: false, at });
      if (now.catches > before.catches) this.land();
    }
  }

  /** Someone else's throw is up for grabs, so it does not count as held. */
  private thrownBy(holder: string): boolean {
    return holder !== this.actorId &&
      this.inner.pointers().some(({ id, name }) => id === holder && decodeCounters(name)?.flying);
  }

  snapshot() {
    const snapshot = this.inner.snapshot();
    if (snapshot.grab && this.thrownBy(snapshot.grab.holder)) snapshot.grab = null;
    return snapshot;
  }

  async beginGrab(): Promise<GrabResult> {
    this.recent.length = 0;
    this.stopFlight();
    const holder = this.inner.snapshot().grab?.holder;
    if (holder && this.thrownBy(holder)) {
      this.mine.catches++;
      this.tell();
      const until = performance.now() + CATCH_WAIT_MS;
      while (this.inner.snapshot().grab?.holder === holder && performance.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    return await this.inner.beginGrab();
  }

  updateGrab(pose: DisplayPose): void {
    const t = performance.now();
    this.recent.push({ t, pose });
    while (this.recent.length > 2 && t - this.recent[0]!.t > VELOCITY_WINDOW_MS) {
      this.recent.shift();
    }
    this.inner.updateGrab(pose);
  }

  endGrab(pose?: DisplayPose): void {
    const thrown = pose && this.inner.snapshot().grab?.holder === this.actorId
      ? this.throwOf(pose)
      : null;
    if (pose && thrown) this.fly(pose, thrown);
    else this.inner.endGrab(pose);
  }

  private throwOf(pose: DisplayPose): Flight | null {
    const now = performance.now();
    const from = this.recent.find(({ t }) => now - t <= VELOCITY_WINDOW_MS);
    const to = this.recent.at(-1);
    if (!from || !to || to.t - from.t < 25) return null;
    const seconds = (to.t - from.t) / 1000;
    const velocity = new THREE.Vector3(...to.pose.position)
      .sub(new THREE.Vector3(...from.pose.position)).divideScalar(seconds);
    if (velocity.length() < THROW_SPEED) return null;
    const delta = new THREE.Quaternion(...to.pose.orientation)
      .multiply(new THREE.Quaternion(...from.pose.orientation).invert());
    if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
    const angle = 2 * Math.acos(Math.min(1, delta.w));
    const spin = new THREE.Vector3(delta.x, delta.y, delta.z);
    if (spin.lengthSq() > 1e-9) spin.setLength(angle / seconds);
    return {
      position: new THREE.Vector3(...pose.position),
      orientation: new THREE.Quaternion(...pose.orientation),
      velocity: velocity.clampLength(0, MAX_SPEED),
      spin: spin.clampLength(0, MAX_SPIN),
    };
  }

  private fly(pose: DisplayPose, flight: Flight): void {
    const rest = Math.min(
      pose.position[1],
      this.options.floor() + this.options.halfHeight * pose.scale[1],
    );
    const started = performance.now();
    let last = started, told = started;
    this.mine.flying = true;
    this.tell();
    this.flightPose = pose;
    this.flight = setInterval(() => {
      const now = performance.now();
      const landed = stepFlight(flight, Math.min(0.05, (now - last) / 1000), rest);
      last = now;
      const { x, y, z, w } = flight.orientation;
      this.flightPose = {
        position: flight.position.toArray(),
        orientation: [x, y, z, w],
        scale: pose.scale,
      };
      if (landed || now - started > MAX_FLIGHT_MS) return this.land();
      try {
        this.inner.updateGrab(this.flightPose);
      } catch {
        // The owner took the grab back, or is gone.
        return this.stopFlight();
      }
      if (now - told > 300) {
        told = now;
        this.tell();
      }
    }, STEP_MS);
  }

  private stopFlight(): void {
    if (this.flight === null) return;
    clearInterval(this.flight);
    this.flight = null;
    this.mine.flying = false;
    this.tell();
  }

  /** Ends a throw of ours where it is. */
  land(): void {
    if (this.flight === null) return;
    this.stopFlight();
    try {
      this.inner.endGrab(this.flightPose ?? undefined);
    } catch { /* the owner is gone */ }
  }

  presentationPose() {
    return this.inner.presentationPose();
  }
  subscribe(listener: () => void) {
    return this.inner.subscribe(listener);
  }
  acquireContent() {
    return this.inner.acquireContent();
  }
  releaseContent() {
    return this.inner.releaseContent();
  }
  pointer(at: Vec3 | null, from?: Vec3 | null) {
    this.inner.pointer(at, from);
  }
  pointers() {
    return this.inner.pointers();
  }
  subscribePointers(listener: () => void) {
    return this.inner.subscribePointers(listener);
  }
  async dispose(): Promise<void> {
    if (this.flight !== null) clearInterval(this.flight);
    this.flight = null;
    this.unsubscribe();
    await this.inner.dispose();
  }
}
