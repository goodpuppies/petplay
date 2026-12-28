/** Presentation/interaction wrapper shared by owned and remote displays. No actor routing here. */
import type { ActorId } from "../../submodules/stageforge/mod.ts";
import type { DisplayDelegate, DisplayPose, GrabResult, MovableDelegate } from "./displayDelegate.ts";

export type DisplayInteraction = {
  phase: "idle" | "acquiring" | "grabbed" | "locked" | "error";
  holder: ActorId | null;
  /** The holder's participant name while locked, when it gave one. */
  holderName?: string | null;
  error: string | null;
};

export class Display<Delegate extends MovableDelegate = DisplayDelegate> {
  private interaction: DisplayInteraction = { phase: "idle", holder: null, error: null };
  private generation = 0;
  private disposed = false;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;
  constructor(readonly delegate: Delegate) {
    this.unsubscribe = delegate.subscribe(() => {
      if (
        this.interaction.phase === "grabbed" &&
        delegate.snapshot().grab?.holder !== delegate.actorId
      ) {
        // Someone else took it, or the owner released our grab (its lease expired).
        const grab = delegate.snapshot().grab;
        const holder = grab?.holder ?? null;
        this.interaction = {
          phase: holder ? "locked" : "idle",
          holder,
          holderName: grab?.name ?? null,
          error: null,
        };
      }
      this.notify();
    });
  }
  state(): DisplayInteraction {
    return { ...this.interaction };
  }
  pose(): DisplayPose {
    return this.delegate.presentationPose();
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
  async beginGrab(): Promise<GrabResult> {
    if (this.disposed) throw new Error("Display is disposed");
    const generation = ++this.generation;
    this.interaction = { phase: "acquiring", holder: null, error: null };
    this.notify();
    try {
      const result = await this.delegate.beginGrab();
      if (this.disposed || generation !== this.generation) {
        return { ok: false, reason: "cancelled" };
      }
      this.interaction = result.ok
        ? { phase: "grabbed", holder: this.delegate.actorId, error: null }
        : {
          phase: result.reason === "cancelled" ? "idle" : "locked",
          holder: result.reason === "locked" ? result.holder : null,
          holderName: result.reason === "locked" ? result.holderName ?? null : null,
          error: null,
        };
      this.notify();
      return result;
    } catch (error) {
      if (!this.disposed && generation === this.generation) {
        this.interaction = { phase: "error", holder: null, error: String(error) };
        this.notify();
      }
      throw error;
    }
  }
  updateGrab(pose: DisplayPose): void {
    if (this.disposed || this.interaction.phase !== "grabbed") return;
    this.delegate.updateGrab(pose);
  }
  endGrab(pose?: DisplayPose): void {
    if (this.disposed) return;
    this.generation++;
    // The delegate also cancels a begin whose grant has not arrived yet.
    this.delegate.endGrab(this.interaction.phase === "grabbed" ? pose : undefined);
    this.interaction = { phase: "idle", holder: null, error: null };
    this.notify();
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.unsubscribe();
    this.listeners.clear();
    await this.delegate.dispose();
  }
}
