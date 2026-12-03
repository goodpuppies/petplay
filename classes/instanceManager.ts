/** Instance-scoped object discovery between already-connected managers. No media or pose routing. */
import { type ActorId, actorState, type Message, PostMan } from "../submodules/stageforge/mod.ts";

export type InstanceObject = {
  id: string;
  kind: string;
  delegate: ActorId;
};
export type RemoteInstanceObject = InstanceObject & { manager: ActorId };
export type InstanceDirectory = {
  instanceId: string;
  epoch: string;
  revision: number;
  objects: InstanceObject[];
};
export type InstanceObjectsUpdate = {
  instanceId: string | null;
  revision: number;
  objects: RemoteInstanceObject[];
};
type Peer = {
  subscription: string;
  directory: InstanceDirectory | null;
  syncing: Promise<boolean> | null;
  error: string | null;
};

const SYNC_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function validDirectory(value: InstanceDirectory): boolean {
  return !!value && typeof value.instanceId === "string" && typeof value.epoch === "string" &&
    Number.isSafeInteger(value.revision) && value.revision >= 0 && Array.isArray(value.objects) &&
    value.objects.every((object) =>
      !!object && typeof object.id === "string" && !!object.id &&
      typeof object.kind === "string" && !!object.kind && typeof object.delegate === "string" &&
      !!object.delegate
    ) && new Set(value.objects.map((object) => object.id)).size === value.objects.length;
}

/** Can run as a dedicated actor or be hosted; callers introduce peers using SET_CONTEXT. */
export function createInstanceManager(): PostMan {
  let instanceId: string | null = null;
  let epoch = crypto.randomUUID();
  let revision = 0;
  let viewRevision = 0;
  const local = new Map<string, InstanceObject & { publisher: ActorId }>();
  const clients = new Set<ActorId>();
  const peers = new Map<ActorId, Peer>();
  const subscriptions = new Map<ActorId, string>();

  const directory = (): InstanceDirectory => ({
    instanceId: instanceId!,
    epoch,
    revision,
    objects: [...local.values()].map(({ publisher: _, ...object }) => ({ ...object })),
  });
  const view = (): InstanceObjectsUpdate => ({
    instanceId,
    revision: viewRevision,
    objects: [...peers].flatMap(([manager, peer]) =>
      (peer.directory?.objects ?? []).map((object) => ({ ...object, manager }))
    ),
  });
  const notify = () => {
    viewRevision++;
    for (const target of clients) {
      actor.PostMessage({ target, type: "INSTANCE_OBJECTS", payload: view() });
    }
  };
  const introduce = async (target: ActorId, snapshot: InstanceDirectory) => {
    const delegates = [...new Set(snapshot.objects.map((object) => object.delegate))];
    if (delegates.length) {
      await actor.PostMessage({ target, type: "ADDCONTACT", payload: delegates }, true);
    }
  };
  const publishDirectory = () => {
    revision++;
    if (!instanceId) return;
    for (const [target, subscription] of subscriptions) {
      const snapshot = directory();
      void introduce(target, snapshot).then(() => {
        if (subscriptions.get(target) !== subscription || snapshot.instanceId !== instanceId) {
          return;
        }
        actor.PostMessage({
          target,
          type: "DIRECTORY",
          payload: { subscription, directory: snapshot },
        });
      }).catch((error) => {
        const peer = peers.get(target);
        if (peer) peer.error = String(error);
      });
    }
  };
  const accept = (
    id: ActorId,
    peer: Peer,
    snapshot: InstanceDirectory,
    fromSync = false,
  ): boolean => {
    if (peers.get(id) !== peer || !validDirectory(snapshot) || snapshot.instanceId !== instanceId) {
      return false;
    }
    if (peer.directory?.epoch === snapshot.epoch && peer.directory.revision >= snapshot.revision) {
      return true;
    }
    if (peer.directory && peer.directory.epoch !== snapshot.epoch && !fromSync) return false;
    peer.directory = structuredClone(snapshot);
    peer.error = null;
    notify();
    return true;
  };
  const sync = (id: ActorId, peer: Peer): Promise<boolean> => {
    if (peer.syncing) return peer.syncing;
    const context = instanceId;
    peer.syncing = (async () => {
      try {
        const snapshot = await withTimeout(
          actor.PostMessage({
            target: id,
            type: "SYNC",
            payload: {
              instanceId: context,
              subscription: peer.subscription,
              epoch,
            },
          }, true) as Promise<InstanceDirectory>,
          SYNC_TIMEOUT_MS,
          `SYNC(${id})`,
        );
        return accept(id, peer, snapshot, true);
      } catch (error) {
        if (peers.get(id) === peer) peer.error = String(error);
        return false;
      } finally {
        peer.syncing = null;
      }
    })();
    return peer.syncing;
  };

  const actor: PostMan = new PostMan(actorState({ name: "instanceManager" }), {
    /** Local discovery controller supplies the current instance and admitted manager IDs. */
    SET_CONTEXT: (payload: { instanceId: string | null; peers: ActorId[] }) => {
      if (
        !payload ||
        (payload.instanceId !== null &&
          (typeof payload.instanceId !== "string" || !payload.instanceId)) ||
        !Array.isArray(payload.peers) || payload.peers.some((id) => typeof id !== "string" || !id)
      ) {
        throw new Error("SET_CONTEXT requires an instanceId and peer manager IDs");
      }
      const changed = instanceId !== payload.instanceId;
      if (changed) {
        instanceId = payload.instanceId;
        epoch = crypto.randomUUID();
        revision = 0;
        local.clear();
        peers.clear();
        subscriptions.clear();
      }
      const wanted = new Set(instanceId ? payload.peers.filter((id) => id !== actor.id) : []);
      let removed = changed;
      for (const id of peers.keys()) {
        if (!wanted.has(id)) {
          peers.delete(id);
          subscriptions.delete(id);
          removed = true;
        }
      }
      const added: Array<[ActorId, Peer]> = [];
      for (const id of wanted) {
        if (!peers.has(id)) {
          const peer: Peer = {
            subscription: crypto.randomUUID(),
            directory: null,
            syncing: null,
            error: null,
          };
          peers.set(id, peer);
          added.push([id, peer]);
        }
      }
      if (removed) notify();
      // Proactively sync newly admitted peers so both controllers don't need to REFRESH in order.
      for (const [id, peer] of added) {
        void sync(id, peer);
      }
      return { instanceId, peers: [...peers.keys()] };
    },
    ATTACH_CLIENT: (payload: { actorId: ActorId }) => {
      if (!payload?.actorId) throw new Error("ATTACH_CLIENT requires actorId");
      // Re-attaching an existing client (e.g. webxr reloaded while keeping its actorId) drops
      // its earlier publications, whose delegate IDs died with the old worker.
      if (clients.has(payload.actorId)) {
        let cleared = false;
        for (const [id, object] of local) {
          if (object.publisher === payload.actorId) {
            local.delete(id);
            cleared = true;
          }
        }
        if (cleared) publishDirectory();
      }
      clients.add(payload.actorId);
      actor.PostMessage({ target: payload.actorId, type: "INSTANCE_OBJECTS", payload: view() });
      return view();
    },
    DETACH_CLIENT: (payload: { actorId: ActorId }) => {
      clients.delete(payload.actorId);
      let removed = false;
      for (const [id, object] of local) {
        if (object.publisher === payload.actorId) {
          local.delete(id);
          removed = true;
        }
      }
      if (removed) publishDirectory();
      return true;
    },
    PUBLISH: (payload: { instanceId: string; object: InstanceObject }, message: Message) => {
      if (!instanceId || payload?.instanceId !== instanceId || !clients.has(message.address.fm)) {
        return false;
      }
      const object = payload.object;
      if (!validDirectory({ instanceId, epoch, revision, objects: [object] })) return false;
      const previous = local.get(object.id);
      if (previous && previous.publisher !== message.address.fm) return false;
      local.set(object.id, {
        id: object.id,
        kind: object.kind,
        delegate: object.delegate,
        publisher: message.address.fm,
      });
      publishDirectory();
      return true;
    },
    UNPUBLISH: (payload: { instanceId: string; id: string }, message: Message) => {
      if (
        payload?.instanceId !== instanceId ||
        local.get(payload.id)?.publisher !== message.address.fm
      ) return false;
      local.delete(payload.id);
      publishDirectory();
      return true;
    },
    /** Only managers admitted locally for this exact instance can subscribe. */
    SYNC: async (
      payload: { instanceId: string; subscription: string; epoch?: string },
      message: Message,
    ) => {
      const peer = peers.get(message.address.fm);
      if (
        !instanceId || payload?.instanceId !== instanceId || !peer ||
        typeof payload.subscription !== "string" || !payload.subscription
      ) throw new Error("Manager is not admitted to this instance");
      subscriptions.set(message.address.fm, payload.subscription);
      const snapshot = directory();
      await introduce(message.address.fm, snapshot);
      // If the caller's epoch is unknown or changed (e.g. peer rejoined or re-trusted),
      // trigger a reverse sync so we don't keep stale directory entries for them.
      if (
        typeof payload.epoch === "string" &&
        payload.epoch &&
        peer.directory?.epoch !== payload.epoch
      ) {
        void sync(message.address.fm, peer);
      }
      return snapshot;
    },
    DIRECTORY: (
      payload: { subscription: string; directory: InstanceDirectory },
      message: Message,
    ) => {
      const peer = peers.get(message.address.fm);
      if (!peer || payload?.subscription !== peer.subscription) return false;
      if (peer.directory && payload.directory?.epoch !== peer.directory.epoch) {
        void sync(message.address.fm, peer);
        return false;
      }
      return accept(message.address.fm, peer, payload.directory);
    },
    /** Explicit retry/reconnect: after peer introductions, exchange authoritative snapshots. */
    REFRESH: async () =>
      await Promise.all([...peers].map(async ([id, peer]) => ({ id, ok: await sync(id, peer) }))),
    STATUS: () => ({
      ...view(),
      local: directory().objects,
      peers: [...peers].map(([id, peer]) => ({ id, error: peer.error })),
    }),
    __SHUTDOWN__: () => {
      peers.clear();
      subscriptions.clear();
      local.clear();
      notify();
      clients.clear();
    },
  });
  return actor;
}
