/** A receiver belongs to one replica; its actor and subscription are released together. */
import { type ActorId, PostMan, resolveActorId } from "../../submodules/stageforge/mod.ts";
import type { DisplayDelegate } from "./displayDelegate.ts";
type ReceiverHost = {
  create: () => Promise<ActorId>;
  start: (actor: ActorId, payload: unknown) => Promise<unknown>;
  shutdown: (actor: ActorId) => Promise<unknown>;
};
const host: ReceiverHost = {
  create: async () =>
    resolveActorId(
      await PostMan.create("../../petplay/remoteMediaOverlay.ts", import.meta.url, {
        worker: "process",
      }),
    ),
  start: (target, payload) => PostMan.PostMessage({ target, type: "STARTMEDIA", payload }, true),
  shutdown: (actor) => PostMan.shutdown(actor),
};
export class DisplayMedia {
  actor: ActorId | null = null;
  crop = { x: 0, y: 0, width: 1, height: 1 };
  private disposed = false;
  private acquired = false;
  constructor(
    private readonly delegate: DisplayDelegate,
    private readonly receiver: ReceiverHost = host,
  ) {}
  async start(): Promise<void> {
    try {
      const feed = await this.delegate.acquireContent();
      this.acquired = true;
      if (this.disposed) {
        await this.delegate.releaseContent();
        return;
      }
      if (!feed?.code) throw new Error("Instance video requires an Iroh share code");
      this.crop = feed.crop ?? this.crop;
      const actor = await this.receiver.create();
      if (this.disposed) {
        await this.receiver.shutdown(actor);
        return;
      }
      this.actor = actor;
      await this.receiver.start(actor, {
        code: feed.code,
        feedId: `instance:${this.delegate.actorId}`,
        name: this.delegate.snapshot().content?.name,
        forDisplay: true,
      });
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const actor = this.actor;
    this.actor = null;
    try {
      if (actor) await this.receiver.shutdown(actor);
    } finally {
      if (this.acquired) await this.delegate.releaseContent();
    }
  }
}
