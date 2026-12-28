/** Local display API over hosted actor messages. One owner, any number of replicas. */
import {
  type ActorId,
  actorState,
  type Message,
  PostMan,
} from "../../submodules/stageforge/mod.ts";
import { PoseSmoother } from "./poseSmoothing.ts";

/** Agreed coordinate frame; shared instances use worldRH. Metres, quaternion [x,y,z,w], positive scale. */
export type DisplayPose = {
  position: [number, number, number];
  orientation: [number, number, number, number];
  scale: [number, number, number];
};
export type DisplayContent = {
  kind: "test-pattern" | "video";
  name: string;
  width: number;
  height: number;
  /** Physical panel dimensions, independent of pixel resolution. */
  widthMeters: number;
  heightMeters: number;
  /** The owner's displayShare, which has this screen's sound and input (`feedOfSharedScreen`). */
  share?: string;
  /** Set when it is a window rather than the monitor called `name`. */
  windowId?: string;
};
export type DisplayFeed = {
  code: string;
  crop?: { x: number; y: number; width: number; height: number };
};
export type DisplaySnapshot = {
  id: string;
  epoch: string;
  revision: number;
  pose: DisplayPose;
  content?: DisplayContent;
  /** `name`: the holder's participant name, as it gave it (display only, not an identity). */
  grab: { holder: ActorId; token: string; name?: string } | null;
};
export type GrabResult =
  | { ok: true; token: string }
  | { ok: false; reason: "locked"; holder: ActorId; holderName?: string }
  | { ok: false; reason: "forbidden" | "cancelled" };
export type Vec3 = [number, number, number];
/**
 * Another participant's laser on this display, in the display's own frame (the frame whose world
 * pose is the display pose, scale included): `at` where it hits, `from` where the ray starts.
 * Display-relative, so a cursor lands on the same content even if participants' origins disagree.
 */
export type DisplayPointer = { id: ActorId; name: string; at: Vec3; from: Vec3 | null };
type PointerUpdate = { name?: string; at: Vec3 | null; from?: Vec3 | null };
type PointersUpdate = { subscription: string; pointers: DisplayPointer[] };

/** Name this worker's participant shows others (grabs, pointers). Defaults to the host name. */
let participantName = (() => {
  try {
    return Deno.hostname();
  } catch {
    return "PetPlay";
  }
})();
export function setLocalParticipantName(name: string): void {
  const trimmed = name.trim().slice(0, MAX_NAME_LENGTH);
  if (trimmed) participantName = trimmed;
}
export function localParticipantName(): string {
  return participantName;
}
const MAX_NAME_LENGTH = 64;
/** A pointer not refreshed for this long is dropped (its owner left the panel or went away). */
const POINTER_TTL_MS = 1000;
const cleanName = (name: unknown, fallback: string) =>
  typeof name === "string" && name.trim() ? name.trim().slice(0, MAX_NAME_LENGTH) : fallback;
const isVec3 = (value: unknown): value is Vec3 =>
  Array.isArray(value) && value.length === 3 &&
  value.every((v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e4);
type GrabReply = { result: GrabResult; snapshot: DisplaySnapshot };
type GrabUpdate = { token: string; sequence: number; pose: DisplayPose };
type StateUpdate = { subscription: string; snapshot: DisplaySnapshot };

export interface DisplayDelegate {
  readonly actorId: ActorId;
  readonly ownerActorId: ActorId;
  readonly ready: Promise<void>;
  /** Last accepted state. Reading never performs an RPC. */
  snapshot(): DisplaySnapshot;
  /**
   * Immediate local grab/release feedback; otherwise the accepted pose, interpolated a little
   * behind real time so another participant's motion is smooth.
   */
  presentationPose(): DisplayPose;
  subscribe(listener: () => void): () => void;
  beginGrab(): Promise<GrabResult>;
  updateGrab(pose: DisplayPose): void;
  endGrab(pose?: DisplayPose): void;
  acquireContent(): Promise<DisplayFeed>;
  releaseContent(): Promise<void>;
  /** Show others this participant's laser on the display (display frame), or `null` to clear. */
  pointer(at: Vec3 | null, from?: Vec3 | null): void;
  /** Other participants' lasers on the display, latest positions. Reading never performs an RPC. */
  pointers(): readonly DisplayPointer[];
  /** Called when a pointer appears, leaves or changes name (not on every move). */
  subscribePointers(listener: () => void): () => void;
  dispose(): Promise<void>;
}
/** What it takes to be moved by hand (`display.ts`): a shared screen, or an app's `SharedPlace`. */
export type MovableDelegate =
  & Pick<DisplayDelegate, "actorId" | "subscribe" | "presentationPose">
  & Pick<DisplayDelegate, "beginGrab" | "updateGrab" | "endGrab" | "dispose">
  & {
    /** Null while it is not known yet. */
    readonly ownerActorId: ActorId | null;
    snapshot(): { pose: DisplayPose; grab: { holder: ActorId; name?: string } | null };
  };
export type OwnedDisplayOptions = {
  content?: DisplayContent;
  acquireContent?: (viewer: ActorId) => Promise<DisplayFeed>;
  releaseContent?: (viewer: ActorId) => void | Promise<void>;
  /** Local policy: who may move it; only the owner by default. */
  canGrab?: (sender: ActorId) => boolean;
  /** How long a holder may go silent before the owner releases its grab (default 1500 ms). */
  grabLeaseMs?: number;
};

/**
 * A grab is a lease: the owner releases it after this long without an update or renewal from the
 * holder, so a holder that crashes or drops off the network can't lock the display for everyone.
 * Measured on the owner's clock only, so participants' clocks never need to agree.
 */
export const DEFAULT_GRAB_LEASE_MS = 1500;
/** A holder renews this often while it holds without moving (well inside the lease). */
const GRAB_RENEW_MS = 400;

export function validPose(pose: DisplayPose): boolean {
  const tuple = (value: unknown, length: number): value is number[] =>
    Array.isArray(value) && value.length === length &&
    value.every((v) => typeof v === "number" && Number.isFinite(v));
  return !!pose && tuple(pose.position, 3) && tuple(pose.orientation, 4) &&
    Math.abs(Math.hypot(...pose.orientation) - 1) < 0.001 && tuple(pose.scale, 3) &&
    pose.scale.every((value) => value > 0);
}
function requirePose(pose: DisplayPose): void {
  if (!validPose(pose)) {
    throw new Error(
      "Display pose must contain finite position, unit quaternion and positive scale",
    );
  }
}

/** Authoritative state machine. Handlers mutate synchronously, before any async work. */
class DisplayAuthority {
  private state: DisplaySnapshot;
  private sequence = 0;
  /** Owner-clock time the holder was last heard from (grant, update or renewal). */
  private heardAt = 0;
  constructor(
    id: string,
    pose: DisplayPose,
    private readonly canGrab: (sender: ActorId) => boolean,
    content?: DisplayContent,
    private readonly leaseMs = DEFAULT_GRAB_LEASE_MS,
  ) {
    requirePose(pose);
    this.state = {
      id,
      epoch: crypto.randomUUID(),
      revision: 0,
      pose: structuredClone(pose),
      ...(content ? { content: structuredClone(content) } : {}),
      grab: null,
    };
  }
  snapshot(): DisplaySnapshot {
    return structuredClone(this.state);
  }
  begin(sender: ActorId, name?: string): GrabReply {
    if (!this.canGrab(sender)) {
      return { result: { ok: false, reason: "forbidden" }, snapshot: this.snapshot() };
    }
    if (this.state.grab && this.state.grab.holder !== sender) {
      return {
        result: {
          ok: false,
          reason: "locked",
          holder: this.state.grab.holder,
          ...(this.state.grab.name ? { holderName: this.state.grab.name } : {}),
        },
        snapshot: this.snapshot(),
      };
    }
    if (!this.state.grab) {
      this.state.grab = {
        holder: sender,
        token: crypto.randomUUID(),
        ...(name ? { name } : {}),
      };
      this.sequence = 0;
      this.state.revision++;
    }
    this.heardAt = performance.now();
    return { result: { ok: true, token: this.state.grab.token }, snapshot: this.snapshot() };
  }
  update(sender: ActorId, update: GrabUpdate, release = false): boolean {
    if (
      !update || !this.state.grab || this.state.grab.holder !== sender ||
      this.state.grab.token !== update.token || !Number.isSafeInteger(update.sequence) ||
      update.sequence <= this.sequence || !validPose(update.pose)
    ) return false;
    this.sequence = update.sequence;
    this.heardAt = performance.now();
    this.state.pose = structuredClone(update.pose);
    if (release) this.state.grab = null;
    this.state.revision++;
    return true;
  }
  /** The holder is still there (holding still). */
  renew(sender: ActorId, token: unknown): boolean {
    if (this.state.grab?.holder !== sender || this.state.grab.token !== token) return false;
    this.heardAt = performance.now();
    return true;
  }
  /** Release a grab whose holder has gone silent past the lease; true when it did. */
  expire(now = performance.now()): boolean {
    if (!this.state.grab || now - this.heardAt <= this.leaseMs) return false;
    this.state.grab = null;
    this.state.revision++;
    return true;
  }
  detach(sender: ActorId): boolean {
    if (this.state.grab?.holder !== sender) return false;
    this.state.grab = null;
    this.state.revision++;
    return true;
  }
}

/** Create the single owner endpoint inside the worker hosting the local display. */
export function createOwnedDisplayDelegate(
  id: string,
  pose: DisplayPose,
  options: OwnedDisplayOptions = {},
): DisplayDelegate {
  if (!id) throw new Error("Display requires a stable object ID");
  const subscribers = new Map<ActorId, string>();
  let facade!: DelegateClient;
  const authority = new DisplayAuthority(
    id,
    pose,
    (sender) => options.canGrab?.(sender) ?? sender === actor.id,
    options.content,
    options.grabLeaseMs,
  );
  // Lasers are ephemeral: not part of the snapshot or its revision, latest value only.
  const pointers = new Map<ActorId, DisplayPointer & { heardAt: number }>();
  const broadcastPointers = () => {
    const list = [...pointers.values()].map(({ heardAt: _, ...pointer }) => pointer);
    for (const [target, subscription] of subscribers) {
      actor.PostMessage({
        target,
        type: "DISPLAY_POINTERS",
        payload: { subscription, pointers: list } satisfies PointersUpdate,
      });
    }
  };
  const leaseMs = options.grabLeaseMs ?? DEFAULT_GRAB_LEASE_MS;
  const leaseTimer = setInterval(() => {
    if (authority.expire()) broadcast();
    const now = performance.now();
    let dropped = false;
    for (const [id, pointer] of pointers) {
      if (now - pointer.heardAt > POINTER_TTL_MS) dropped = pointers.delete(id);
    }
    if (dropped) broadcastPointers();
  }, Math.max(25, Math.min(250, leaseMs / 4)));
  const broadcast = () => {
    const snapshot = authority.snapshot();
    for (const [target, subscription] of subscribers) {
      actor.PostMessage({ target, type: "DISPLAY_STATE", payload: { subscription, snapshot } });
    }
  };
  const actor: PostMan = new PostMan(actorState({ name: "displayDelegate" }), {
    DESCRIBE: () => authority.snapshot(),
    SUBSCRIBE: (payload: { subscription: string }, message: Message) => {
      if (!payload || typeof payload.subscription !== "string" || !payload.subscription) {
        throw new Error("Subscription token required");
      }
      subscribers.set(message.address.fm, payload.subscription);
      return authority.snapshot();
    },
    ACQUIRE_CONTENT: async (_: unknown, message: Message) => {
      if (!subscribers.has(message.address.fm)) throw new Error("Subscribe before acquiring content");
      if (!options.acquireContent) throw new Error("Display has no video source");
      const subscription = subscribers.get(message.address.fm);
      try {
        const feed = await options.acquireContent(message.address.fm);
        if (subscribers.get(message.address.fm) !== subscription) throw new Error("Content subscription ended during acquisition");
        return feed;
      } catch (error) {
        await options.releaseContent?.(message.address.fm);
        throw error;
      }
    },
    RELEASE_CONTENT: async (_: unknown, message: Message) => {
      await options.releaseContent?.(message.address.fm);
      return true;
    },
    UNSUBSCRIBE: async (payload: { subscription: string }, message: Message) => {
      if (subscribers.get(message.address.fm) !== payload?.subscription) return false;
      subscribers.delete(message.address.fm);
      if (authority.detach(message.address.fm)) broadcast();
      if (pointers.delete(message.address.fm)) broadcastPointers();
      await options.releaseContent?.(message.address.fm);
      return true;
    },
    BEGIN_GRAB: (payload: { name?: string } | null, message: Message) => {
      if (!subscribers.has(message.address.fm)) {
        throw new Error("Subscribe before grabbing a display");
      }
      if (authority.expire()) broadcast();
      const name = cleanName(payload?.name, "");
      const reply = authority.begin(message.address.fm, name || undefined);
      if (reply.result.ok) broadcast();
      return reply;
    },
    RENEW_GRAB: (payload: { token: string }, message: Message) =>
      authority.renew(message.address.fm, payload?.token),
    POINTER: (payload: PointerUpdate, message: Message) => {
      const sender = message.address.fm;
      if (!subscribers.has(sender)) return false;
      if (!payload || payload.at === null || !isVec3(payload.at)) {
        if (pointers.delete(sender)) broadcastPointers();
        return true;
      }
      const previous = pointers.get(sender);
      pointers.set(sender, {
        id: sender,
        name: cleanName(payload.name, previous?.name ?? "Someone"),
        at: payload.at,
        from: isVec3(payload.from) ? payload.from : null,
        heardAt: performance.now(),
      });
      broadcastPointers();
      return true;
    },
    UPDATE_GRAB: (payload: GrabUpdate, message: Message) => {
      const accepted = authority.update(message.address.fm, payload);
      if (accepted) broadcast();
      return accepted;
    },
    END_GRAB: (payload: GrabUpdate, message: Message) => {
      const accepted = authority.update(message.address.fm, payload, true);
      if (accepted) broadcast();
      return accepted;
    },
    DISPLAY_STATE: (payload: StateUpdate, message: Message) =>
      facade.receive(payload, message.address.fm),
    DISPLAY_POINTERS: (payload: PointersUpdate, message: Message) =>
      facade.receivePointers(payload, message.address.fm),
    __SHUTDOWN__: async () => {
      clearInterval(leaseTimer);
      facade.shutdown();
      const releases: Promise<unknown>[] = [];
      for (const [target, subscription] of subscribers) {
        releases.push(Promise.resolve(options.releaseContent?.(target)));
        if (target !== actor.id) {
          actor.PostMessage({ target, type: "DISPLAY_CLOSED", payload: { subscription } });
        }
      }
      subscribers.clear();
      await Promise.all(releases);
    },
  });
  facade = new DelegateClient(actor, actor.id, true, authority.snapshot());
  return facade;
}

/**
 * Construct B's local replica and subscribe through an existing Stageforge route to A.
 * Remote owners must first be introduced (e.g. manager ADDCONTACT on a trusted connection).
 * SUBSCRIBE teaches A's hub the return route to this replica. This factory does not dial peers.
 * Cross-hub coverage: displayDelegate.remote.test.ts (native iroh, separate processes).
 */
export async function connectDisplayDelegate(ownerActorId: ActorId): Promise<DisplayDelegate> {
  let facade!: DelegateClient;
  const actor = new PostMan(actorState({ name: "displayReplica" }), {
    DISPLAY_STATE: (payload: StateUpdate, message: Message) =>
      facade.receive(payload, message.address.fm),
    DISPLAY_POINTERS: (payload: PointersUpdate, message: Message) =>
      facade.receivePointers(payload, message.address.fm),
    DISPLAY_CLOSED: (payload: { subscription: string }, message: Message) =>
      facade.closed(payload, message.address.fm),
    __SHUTDOWN__: () => facade.shutdown(),
  });
  facade = new DelegateClient(actor, ownerActorId, false);
  try {
    await facade.ready;
    return facade;
  } catch (error) {
    await actor.dispose();
    throw error;
  }
}

/** Same local API for owned and replicated displays; all authority decisions go through messages. */
class DelegateClient implements DisplayDelegate {
  readonly ready: Promise<void>;
  private readonly subscription = crypto.randomUUID();
  private accepted: DisplaySnapshot | null;
  private prediction:
    | { token: string; pose: DisplayPose; sequence: number; released: boolean }
    | null = null;
  private heldToken: string | null = null;
  /** Plays other participants' motion back smoothly; see poseSmoothing.ts. */
  private readonly smoother = new PoseSmoother();
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private sequence = 0;
  private attempt = 0;
  private beginning: Promise<GrabResult> | null = null;
  private disposed = false;
  private connected = true;
  private subscriptionStarted = false;
  private readonly listeners = new Set<() => void>();
  private remotePointers: DisplayPointer[] = [];
  private pointerKey = "";
  private readonly pointerListeners = new Set<() => void>();
  constructor(
    private readonly actor: PostMan,
    private readonly remoteActorId: ActorId,
    private readonly owned: boolean,
    initial?: DisplaySnapshot,
  ) {
    this.accepted = initial ?? null;
    this.ready = this.initialize();
  }
  get actorId(): ActorId {
    return this.actor.id;
  }
  /** The grab this client holds; while set, it renews the lease so holding still keeps it. */
  private get held(): string | null {
    return this.heldToken;
  }
  private set held(token: string | null) {
    if (token === this.heldToken) return;
    this.heldToken = token;
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
    if (!token) return;
    this.renewTimer = setInterval(() => {
      if (this.disposed || !this.connected || this.heldToken !== token) return;
      this.actor.PostMessage({ target: this.ownerActorId, type: "RENEW_GRAB", payload: { token } });
    }, GRAB_RENEW_MS);
  }
  get ownerActorId(): ActorId {
    return this.owned ? this.actor.id : this.remoteActorId;
  }
  private async initialize(): Promise<void> {
    await this.actor.ready;
    if (this.disposed) return;
    this.subscriptionStarted = true;
    const snapshot = await this.actor.PostMessage({
      target: this.ownerActorId,
      type: "SUBSCRIBE",
      payload: { subscription: this.subscription },
    }, true) as DisplaySnapshot;
    if (!this.disposed) this.apply(snapshot);
  }
  private active(): void {
    if (this.disposed || !this.connected) throw new Error("Display delegate is disconnected");
  }
  snapshot(): DisplaySnapshot {
    if (!this.accepted) throw new Error("Display delegate is not ready");
    return structuredClone(this.accepted);
  }
  presentationPose(): DisplayPose {
    if (this.prediction) return structuredClone(this.prediction.pose);
    return this.smoother.sample(performance.now()) ?? this.snapshot().pose;
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private notify(): void {
    for (const listener of this.listeners) listener();
  }
  receive(update: StateUpdate, sender: ActorId): boolean {
    if (
      this.disposed || !this.connected || sender !== this.ownerActorId ||
      update?.subscription !== this.subscription
    ) return false;
    return this.apply(update.snapshot);
  }
  private apply(snapshot: DisplaySnapshot): boolean {
    if (
      !snapshot || !validPose(snapshot.pose) || !Number.isSafeInteger(snapshot.revision) ||
      snapshot.revision < 0
    ) return false;
    // A replacement owner requires a fresh replica/subscription, never an unsolicited epoch swap.
    if (
      this.accepted &&
      (snapshot.id !== this.accepted.id || snapshot.epoch !== this.accepted.epoch ||
        snapshot.revision <= this.accepted.revision)
    ) return false;
    // Our own motion is already shown immediately: no playback delay while we hold, nor when our
    // release lands (the prediction showed that pose already).
    const ours = this.prediction != null || this.held != null;
    this.smoother.push(snapshot.pose, performance.now(), this.accepted == null || ours);
    this.accepted = structuredClone(snapshot);
    if (this.prediction && snapshot.grab?.token !== this.prediction.token) this.prediction = null;
    if (this.held && snapshot.grab?.token !== this.held) this.held = null;
    this.notify();
    return true;
  }
  receivePointers(update: PointersUpdate, sender: ActorId): boolean {
    if (
      this.disposed || !this.connected || sender !== this.ownerActorId ||
      update?.subscription !== this.subscription || !Array.isArray(update.pointers)
    ) return false;
    this.remotePointers = update.pointers.filter((pointer) =>
      pointer && pointer.id !== this.actor.id && isVec3(pointer.at)
    );
    const key = this.remotePointers.map((pointer) => `${pointer.id}\u0000${pointer.name}`).join("\n");
    if (key !== this.pointerKey) {
      this.pointerKey = key;
      for (const listener of this.pointerListeners) listener();
    }
    return true;
  }
  pointer(at: Vec3 | null, from: Vec3 | null = null): void {
    if (this.disposed || !this.connected) return;
    this.actor.PostMessage({
      target: this.ownerActorId,
      type: "POINTER",
      payload: { name: participantName, at, from } satisfies PointerUpdate,
    });
  }
  pointers(): readonly DisplayPointer[] {
    return this.remotePointers;
  }
  subscribePointers(listener: () => void): () => void {
    this.pointerListeners.add(listener);
    return () => {
      this.pointerListeners.delete(listener);
    };
  }
  closed(payload: { subscription: string }, sender: ActorId): boolean {
    if (
      sender !== this.ownerActorId || payload?.subscription !== this.subscription || this.disposed
    ) return false;
    this.connected = false;
    this.attempt++;
    this.held = null;
    this.prediction = null;
    this.remotePointers = [];
    this.notify();
    return true;
  }
  beginGrab(): Promise<GrabResult> {
    this.active();
    if (this.beginning) return this.beginning;
    if (this.held) return Promise.resolve({ ok: true, token: this.held });
    const attempt = ++this.attempt;
    this.beginning = (async () => {
      await this.ready;
      this.active();
      if (attempt !== this.attempt) return { ok: false, reason: "cancelled" } as const;
      const reply = await this.actor.PostMessage({
        target: this.ownerActorId,
        type: "BEGIN_GRAB",
        payload: { name: participantName },
      }, true) as GrabReply;
      if (this.disposed || !this.connected) return { ok: false, reason: "cancelled" } as const;
      this.apply(reply.snapshot);
      if (reply.result.ok && attempt !== this.attempt) {
        this.actor.PostMessage({
          target: this.ownerActorId,
          type: "END_GRAB",
          payload: {
            token: reply.result.token,
            sequence: 1,
            pose: reply.snapshot.pose,
          },
        });
        return { ok: false, reason: "cancelled" } as const;
      }
      if (
        reply.result.ok &&
        (this.accepted?.grab?.token !== reply.result.token ||
          this.accepted.grab.holder !== this.actor.id)
      ) {
        return { ok: false, reason: "cancelled" } as const;
      }
      if (reply.result.ok) {
        this.held = reply.result.token;
        this.sequence = 0;
      }
      return reply.result;
    })().finally(() => {
      this.beginning = null;
    });
    return this.beginning;
  }
  updateGrab(pose: DisplayPose): void {
    this.active();
    requirePose(pose);
    if (!this.held) throw new Error("Acquire the display grab before moving it");
    const update: GrabUpdate = {
      token: this.held,
      sequence: ++this.sequence,
      pose: structuredClone(pose),
    };
    this.prediction = { ...update, released: false };
    this.actor.PostMessage({ target: this.ownerActorId, type: "UPDATE_GRAB", payload: update });
    this.notify();
  }
  endGrab(pose?: DisplayPose): void {
    this.active();
    if (pose) requirePose(pose);
    this.attempt++;
    if (!this.held) return;
    const update: GrabUpdate = {
      token: this.held,
      sequence: ++this.sequence,
      pose: structuredClone(pose ?? this.presentationPose()),
    };
    this.held = null;
    this.prediction = { ...update, released: true };
    this.actor.PostMessage({ target: this.ownerActorId, type: "END_GRAB", payload: update });
    this.notify();
  }
  async acquireContent(): Promise<DisplayFeed> {
    await this.ready;
    this.active();
    return await this.actor.PostMessage({ target: this.ownerActorId, type: "ACQUIRE_CONTENT", payload: null }, true) as DisplayFeed;
  }
  async releaseContent(): Promise<void> {
    if (this.disposed || !this.connected) return;
    await this.actor.PostMessage({ target: this.ownerActorId, type: "RELEASE_CONTENT", payload: null }, true);
  }
  /** @internal Also runs when Stageforge shuts down the replica host. */
  shutdown(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.attempt++;
    this.held = null;
    this.prediction = null;
    if (this.connected && !this.owned && this.subscriptionStarted) {
      this.actor.PostMessage({
        target: this.ownerActorId,
        type: "UNSUBSCRIBE",
        payload: { subscription: this.subscription },
      });
    }
    this.listeners.clear();
    this.pointerListeners.clear();
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.shutdown();
    await this.actor.dispose();
  }
}
