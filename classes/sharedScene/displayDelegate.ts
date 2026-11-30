/** Local display API over hosted actor messages. One owner, any number of replicas. */
import {
  type ActorId,
  actorState,
  type Message,
  PostMan,
} from "../../submodules/stageforge/mod.ts";

/** Agreed coordinate frame; shared instances use worldRH. Metres, quaternion [x,y,z,w], positive scale. */
export type DisplayPose = {
  position: [number, number, number];
  orientation: [number, number, number, number];
  scale: [number, number, number];
};
export type DisplaySnapshot = {
  id: string;
  epoch: string;
  revision: number;
  pose: DisplayPose;
  grab: { holder: ActorId; token: string } | null;
};
export type GrabResult =
  | { ok: true; token: string }
  | { ok: false; reason: "locked"; holder: ActorId }
  | { ok: false; reason: "forbidden" | "cancelled" };
type GrabReply = { result: GrabResult; snapshot: DisplaySnapshot };
type GrabUpdate = { token: string; sequence: number; pose: DisplayPose };
type StateUpdate = { subscription: string; snapshot: DisplaySnapshot };

export interface DisplayDelegate {
  readonly actorId: ActorId;
  readonly ownerActorId: ActorId;
  readonly ready: Promise<void>;
  /** Last accepted state. Reading never performs an RPC. */
  snapshot(): DisplaySnapshot;
  /** Immediate local grab/release feedback, otherwise the accepted pose. No interpolation yet. */
  presentationPose(): DisplayPose;
  subscribe(listener: () => void): () => void;
  beginGrab(): Promise<GrabResult>;
  updateGrab(pose: DisplayPose): void;
  endGrab(pose?: DisplayPose): void;
  dispose(): Promise<void>;
}
export type OwnedDisplayOptions = {
  /** Local policy; remote participants are view-only by default. */
  canGrab?: (sender: ActorId) => boolean;
};

function validPose(pose: DisplayPose): boolean {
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
  constructor(
    id: string,
    pose: DisplayPose,
    private readonly canGrab: (sender: ActorId) => boolean,
  ) {
    requirePose(pose);
    this.state = {
      id,
      epoch: crypto.randomUUID(),
      revision: 0,
      pose: structuredClone(pose),
      grab: null,
    };
  }
  snapshot(): DisplaySnapshot {
    return structuredClone(this.state);
  }
  begin(sender: ActorId): GrabReply {
    if (!this.canGrab(sender)) {
      return { result: { ok: false, reason: "forbidden" }, snapshot: this.snapshot() };
    }
    if (this.state.grab && this.state.grab.holder !== sender) {
      return {
        result: { ok: false, reason: "locked", holder: this.state.grab.holder },
        snapshot: this.snapshot(),
      };
    }
    if (!this.state.grab) {
      this.state.grab = { holder: sender, token: crypto.randomUUID() };
      this.sequence = 0;
      this.state.revision++;
    }
    return { result: { ok: true, token: this.state.grab.token }, snapshot: this.snapshot() };
  }
  update(sender: ActorId, update: GrabUpdate, release = false): boolean {
    if (
      !update || !this.state.grab || this.state.grab.holder !== sender ||
      this.state.grab.token !== update.token || !Number.isSafeInteger(update.sequence) ||
      update.sequence <= this.sequence || !validPose(update.pose)
    ) return false;
    this.sequence = update.sequence;
    this.state.pose = structuredClone(update.pose);
    if (release) this.state.grab = null;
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
  );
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
    UNSUBSCRIBE: (payload: { subscription: string }, message: Message) => {
      if (subscribers.get(message.address.fm) !== payload?.subscription) return false;
      subscribers.delete(message.address.fm);
      if (authority.detach(message.address.fm)) broadcast();
      return true;
    },
    BEGIN_GRAB: (_payload: unknown, message: Message) => {
      if (!subscribers.has(message.address.fm)) {
        throw new Error("Subscribe before grabbing a display");
      }
      const reply = authority.begin(message.address.fm);
      if (reply.result.ok) broadcast();
      return reply;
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
    __SHUTDOWN__: () => {
      facade.shutdown();
      for (const [target, subscription] of subscribers) {
        if (target !== actor.id) {
          actor.PostMessage({ target, type: "DISPLAY_CLOSED", payload: { subscription } });
        }
      }
      subscribers.clear();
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
  private held: string | null = null;
  private sequence = 0;
  private attempt = 0;
  private beginning: Promise<GrabResult> | null = null;
  private disposed = false;
  private connected = true;
  private subscriptionStarted = false;
  private readonly listeners = new Set<() => void>();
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
    return structuredClone(this.prediction?.pose ?? this.snapshot().pose);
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
    this.accepted = structuredClone(snapshot);
    if (this.prediction && snapshot.grab?.token !== this.prediction.token) this.prediction = null;
    if (this.held && snapshot.grab?.token !== this.held) this.held = null;
    this.notify();
    return true;
  }
  closed(payload: { subscription: string }, sender: ActorId): boolean {
    if (
      sender !== this.ownerActorId || payload?.subscription !== this.subscription || this.disposed
    ) return false;
    this.connected = false;
    this.attempt++;
    this.held = null;
    this.prediction = null;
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
        payload: null,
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
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.shutdown();
    await this.actor.dispose();
  }
}
