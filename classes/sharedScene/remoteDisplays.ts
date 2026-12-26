/** Reconcile a manager directory into local display wrappers, with stale-connect fencing. */
import type { InstanceObjectsUpdate, RemoteInstanceObject } from "../instanceManager.ts";
import { Display } from "./display.ts";
import { connectDisplayDelegate, type DisplayDelegate } from "./displayDelegate.ts";

export type RemoteDisplayEntry = {
  key: string;
  object: RemoteInstanceObject;
  display: Display | null;
  error: string | null;
};
const RETRY_MS = 5000;

export class RemoteDisplays {
  private instanceId: string | null = null;
  private revision = -1;
  private disposed = false;
  private readonly entries = new Map<string, RemoteDisplayEntry>();
  private readonly pending = new Set<Promise<void>>();
  private snapshot: RemoteDisplayEntry[] = [];
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly connect: (id: RemoteInstanceObject["delegate"]) => Promise<DisplayDelegate> =
      connectDisplayDelegate,
  ) {}
  list = (): RemoteDisplayEntry[] => this.snapshot;
  subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private notify(): void {
    this.snapshot = [...this.entries.values()];
    for (const listener of this.listeners) listener();
  }
  update(update: InstanceObjectsUpdate): void {
    if (
      this.disposed || (update.instanceId === this.instanceId && update.revision <= this.revision)
    ) return;
    const changedContext = update.instanceId !== this.instanceId;
    this.instanceId = update.instanceId;
    this.revision = update.revision;
    const wanted = new Map(
      update.objects.filter((object) => object.kind === "display").map(
        (object) => [JSON.stringify([object.manager, object.id]), object],
      ),
    );
    for (const [key, entry] of this.entries) {
      if (changedContext || wanted.get(key)?.delegate !== entry.object.delegate) {
        this.entries.delete(key);
        void entry.display?.dispose().catch((error) =>
          console.error("[shared-scene] display cleanup:", error)
        );
      }
    }
    for (const [key, object] of wanted) if (!this.entries.has(key)) this.open(key, object);
    this.notify();
  }
  private open(key: string, object: RemoteInstanceObject): void {
      const entry: RemoteDisplayEntry = { key, object: { ...object }, display: null, error: null };
      this.entries.set(key, entry);
      const pending = this.connect(object.delegate).then(async (delegate) => {
        if (this.disposed || this.entries.get(key) !== entry) {
          await delegate.dispose();
          return;
        }
        entry.display = new Display(delegate);
        this.notify();
      }).catch((error) => {
        if (this.entries.get(key) !== entry) return;
        entry.error = String(error);
        this.notify();
        // The route to its owner may still be coming up.
        setTimeout(() => {
          if (this.disposed || this.entries.get(key) !== entry) return;
          this.entries.delete(key);
          this.open(key, object);
        }, RETRY_MS);
      }).finally(() => this.pending.delete(pending));
      this.pending.add(pending);
  }
  async settled(): Promise<void> {
    await Promise.all([...this.pending]);
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const displays = [...this.entries.values()].flatMap((entry) =>
      entry.display ? [entry.display] : []
    );
    this.entries.clear();
    this.notify();
    this.listeners.clear();
    await Promise.all(displays.map((display) => display.dispose()));
    // Pending connections dispose themselves if they finish after removal; do not block shutdown on a network reply.
  }
}
