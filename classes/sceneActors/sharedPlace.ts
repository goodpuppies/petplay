/**
 * Where a shared object is and who holds it, as ordinary shared state: `pose` is `live` while it is
 * carried and a confirmed change once it is let go. Nothing about it is special to PetPlay's own
 * code; an app can have more of these, one for each thing that can be moved on its own.
 *
 * It answers to the same calls as a shared screen's delegate (`MovableDelegate`), which
 * `sharedObject.tsx` uses. Put {@link SharedPlace.state} in the actor's state.
 */
import { type ActorId, sharedState } from "../../submodules/stageforge/mod.ts";
import {
  DEFAULT_GRAB_LEASE_MS,
  type DisplayPose,
  type GrabResult,
  type MovableDelegate,
  validPose,
} from "../sharedScene/displayDelegate.ts";
import { PoseSmoother } from "../sharedScene/poseSmoothing.ts";

type Holder = { id: ActorId; name: string };
type Place = { pose: DisplayPose; holder: Holder | null };

/** Said this often while it is held still, so that the owner knows the holder is there. */
const RENEW_MS = 400;
const LEASE_CHECK_MS = 250;

const poseOnly = (pose: DisplayPose): Partial<Place> => validPose(pose) ? { pose } : {};

export class SharedPlace implements MovableDelegate {
  readonly state = sharedState(
    {
      pose: { position: [0, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] },
      holder: null,
    } as Place,
    {
      actions: {
        /** Whoever the owner hears first has it. */
        take: ({ holder }, _: void, { id, name }) =>
          holder && holder.id !== id ? {} : { holder: { id, name } },
        drop: ({ holder }, pose: DisplayPose, { id }) =>
          holder?.id === id ? { ...poseOnly(pose), holder: null } : {},
        /** The owner puts it somewhere. */
        put: (_, pose: DisplayPose, { owner }) => owner ? poseOnly(pose) : {},
        /** The owner takes it from someone who is gone. */
        free: ({ holder }, id: ActorId, { owner }) =>
          owner && holder?.id === id ? { holder: null } : {},
      },
      // Only actions, except that its holder moves it.
      allow: ({ keys, change, action, state }, { id }) =>
        action !== null ||
        (keys.every((key) => key === "pose") && state.holder?.id === id &&
          validPose(change.pose as DisplayPose)),
    },
  );
  /** Plays someone else's motion back smoothly. */
  private readonly smoother = new PoseSmoother();
  private mine = false;
  private held = false;
  private attempt = 0;
  /** A hand of this user is on it, whether it has it yet or not. */
  private wanted = false;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private leaseTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    this.state.subscribe(() => this.changed());
  }

  /** As the owner (`owner` null) at `pose`, or as a copy. Goes on where it was after a hot reload. */
  start({ owner, name, pose }: { owner: ActorId | null; name: string; pose: () => DisplayPose }) {
    const { state } = this;
    const kept = state.ready;
    state.start({ owner, name });
    if (!kept && state.isOwner) state.do.put(pose());
    // The hand that held it was in the previous version.
    if (kept && this.holder()?.id === this.actorId) state.do.drop(state.get().pose);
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
  private holder(): Holder | null {
    return this.state.get().holder;
  }

  snapshot() {
    const { pose, holder } = this.state.get();
    return {
      pose: structuredClone(pose),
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
    this.wanted = true;
    if (!this.state.ready) await this.ready;
    // Let go meanwhile.
    if (attempt !== this.attempt) return { ok: false, reason: "cancelled" };
    this.state.do.take();
    await this.state.settled();
    if (attempt !== this.attempt) {
      // It was still someone else's when it was let go here, and is given to nobody's hand now.
      if (!this.wanted && this.holder()?.id === this.actorId) {
        this.state.do.drop(this.state.get().pose);
      }
      return { ok: false, reason: "cancelled" };
    }
    const holder = this.holder();
    if (!holder) return { ok: false, reason: "forbidden" };
    if (holder.id !== this.actorId) {
      return { ok: false, reason: "locked", holder: holder.id, holderName: holder.name };
    }
    this.hold(true);
    return { ok: true, token: holder.id };
  }
  updateGrab(pose: DisplayPose): void {
    if (this.held) this.state.live({ pose });
  }
  endGrab(pose?: DisplayPose): void {
    this.attempt++;
    this.wanted = false;
    this.hold(false);
    // Also when the answer to taking it has not come yet.
    if (this.holder()?.id === this.actorId) this.state.do.drop(pose ?? this.state.get().pose);
  }

  /** Puts it at `pose`, unless someone else holds it. */
  async moveTo(pose: DisplayPose): Promise<boolean> {
    if (!(await this.beginGrab()).ok) return false;
    this.endGrab(pose);
    return true;
  }

  dispose(): Promise<void> {
    this.hold(false);
    if (this.leaseTimer !== null) clearInterval(this.leaseTimer);
    this.leaseTimer = null;
    return Promise.resolve();
  }

  private hold(held: boolean): void {
    this.held = held;
    if (this.renewTimer !== null) clearInterval(this.renewTimer);
    this.renewTimer = held
      ? setInterval(() => this.state.live({ pose: this.state.get().pose }), RENEW_MS)
      : null;
  }

  private changed(): void {
    const { state } = this;
    if (!state.ready) return;
    const holder = this.holder();
    // Someone else took it, or the owner did not hear from here for too long.
    if (this.held && holder?.id !== this.actorId) this.hold(false);
    // One's own motion was shown already, also the moment it is let go.
    const mine = holder?.id === this.actorId;
    this.smoother.push(
      state.get().pose,
      performance.now(),
      mine || this.mine || this.smoother.sample(0) === null,
    );
    this.mine = mine;

    const watch = state.isOwner && holder !== null && !mine;
    if (watch === (this.leaseTimer !== null)) return;
    if (this.leaseTimer !== null) clearInterval(this.leaseTimer);
    this.leaseTimer = watch ? setInterval(() => this.checkLease(), LEASE_CHECK_MS) : null;
  }

  private checkLease(): void {
    const holder = this.holder();
    if (holder && this.state.quietFor(holder.id) > DEFAULT_GRAB_LEASE_MS) {
      this.state.do.free(holder.id);
    }
  }
}
