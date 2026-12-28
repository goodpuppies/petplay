/**
 * Where a shared object is, as ordinary shared state: whoever carries it holds the field `pose`, which
 * is `live` until they let go. Nothing about it is special to PetPlay's own code; an app can have more
 * of these, one for each thing that can be moved on its own.
 *
 * It answers to the same calls as a shared screen's delegate (`MovableDelegate`), which
 * `sharedObject.tsx` uses. Put {@link SharedPlace.state} in the actor's state.
 */
import { type ActorId, sharedState } from "../../submodules/stageforge/mod.ts";
import {
  type DisplayPose,
  type GrabResult,
  type MovableDelegate,
  validPose,
} from "../sharedScene/displayDelegate.ts";
import { PoseSmoother } from "../sharedScene/poseSmoothing.ts";

export class SharedPlace implements MovableDelegate {
  readonly state = sharedState(
    { pose: { position: [0, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] } as DisplayPose },
    { allow: ({ change, hold }) => hold || change.pose === undefined || validPose(change.pose) },
  );
  /** Plays someone else's motion back smoothly. */
  private readonly smoother = new PoseSmoother();
  private mine = false;
  private held = false;
  private attempt = 0;

  constructor() {
    this.state.subscribe(() => this.changed());
  }

  /** As the owner (`owner` null) at `pose`, or as a copy. Goes on where it was after a hot reload. */
  start({ owner, name, pose }: { owner: ActorId | null; name: string; pose: () => DisplayPose }) {
    const kept = this.state.ready;
    this.state.start({ owner, name });
    if (!kept && this.state.isOwner) this.state.set({ pose: pose() });
  }

  get actorId(): ActorId {
    return this.state.me.id;
  }
  get ownerActorId(): ActorId | null {
    return this.state.isOwner ? this.actorId : this.state.people[0]?.id ?? null;
  }
  get ready(): Promise<void> {
    return this.state.whenReady();
  }

  snapshot() {
    const holder = this.state.holder("pose");
    return {
      pose: structuredClone(this.state.get().pose) as DisplayPose,
      grab: holder && { holder: holder.id, name: holder.name },
    };
  }
  presentationPose(): DisplayPose {
    return (this.held ? null : this.smoother.sample(performance.now())) ?? this.snapshot().pose;
  }
  subscribe(listener: () => void): () => void {
    return this.state.subscribe(listener);
  }

  async beginGrab(): Promise<GrabResult> {
    const attempt = ++this.attempt;
    const got = await this.state.hold("pose");
    if (attempt !== this.attempt) return { ok: false, reason: "cancelled" };
    if (!got.ok) {
      const { holder } = got;
      return holder
        ? { ok: false, reason: "locked", holder: holder.id, holderName: holder.name }
        : { ok: false, reason: "forbidden" };
    }
    this.held = true;
    return { ok: true, token: this.actorId };
  }
  updateGrab(pose: DisplayPose): void {
    if (this.held) this.state.live({ pose });
  }
  endGrab(pose?: DisplayPose): void {
    this.attempt++;
    this.held = false;
    this.state.release(pose ? { pose } : "pose");
  }

  /** Puts it at `pose`; false when someone holds it. */
  moveTo(pose: DisplayPose): boolean {
    return this.state.set({ pose });
  }

  dispose(): Promise<void> {
    this.held = false;
    return Promise.resolve();
  }

  private changed(): void {
    if (!this.state.ready) return;
    const mine = this.state.holder("pose")?.me === true;
    // The owner did not hear from here for too long.
    if (!mine) this.held = false;
    // One's own motion was shown already, also the moment it is let go.
    this.smoother.push(
      this.state.get().pose as DisplayPose,
      performance.now(),
      mine || this.mine || this.smoother.sample(0) === null,
    );
    this.mine = mine;
  }
}
