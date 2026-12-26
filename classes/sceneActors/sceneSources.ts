/**
 * `webxr`'s side of scene sources: which actor draws which source, and telling them what they need
 * to know about the scene they are drawn into (`protocol.ts`). `webxr` forwards controller rays to
 * the actor whose source the ray is on, as it does for Settings and the wrist menu.
 */
import { type ActorId, PostMan } from "../../submodules/stageforge/mod.ts";
import { DEFAULT_OVERLAY_SOURCE_ID } from "../overlaySceneMerge.ts";
import type { SceneHost, SceneSourceRequest } from "./protocol.ts";

const RESERVED: ReadonlySet<string> = new Set([DEFAULT_OVERLAY_SOURCE_ID, "settings", "chrome"]);

export class SceneSources {
  private readonly actors = new Map<string, string>();
  private listening = false;

  constructor(
    private readonly host: () => SceneHost,
    /** A source is gone: drop its scene and any ray on it. */
    private readonly removed: (sourceId: string) => void,
  ) {}

  add({ sourceId, actor }: SceneSourceRequest): SceneHost {
    // Surface ids are `<sourceId>:<id>`.
    if (!/^[\w.-]+$/.test(sourceId) || RESERVED.has(sourceId)) {
      throw new Error(`not a usable scene source id: ${JSON.stringify(sourceId)}`);
    }
    if (!this.listening) {
      this.listening = true;
      PostMan.onContactRemoved((contact) => {
        for (const [id, owner] of this.actors) if (owner === contact) this.remove(id);
      });
    }
    PostMan.defaultInstance.state.addressBook.add(actor as ActorId);
    this.actors.set(sourceId, actor);
    return this.host();
  }

  remove(sourceId: string): boolean {
    if (!this.actors.delete(sourceId)) return false;
    this.removed(sourceId);
    return true;
  }

  actorOf(sourceId: string): string | null {
    return this.actors.get(sourceId) ?? null;
  }

  /** Something in {@link SceneHost} changed. */
  notify(): void {
    if (this.actors.size === 0) return;
    const payload = this.host();
    for (const target of this.actors.values()) {
      PostMan.PostMessage({ target, type: "SCENEHOST", payload });
    }
  }

  /** For `webxr`'s hot reload, which keeps its actor id but loses this. */
  snapshot(): SceneSourceRequest[] {
    return [...this.actors].map(([sourceId, actor]) => ({ sourceId, actor }));
  }

  restore(sources: SceneSourceRequest[] | undefined): void {
    for (const source of sources ?? []) this.add(source);
    this.notify();
  }
}
