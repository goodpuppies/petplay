/**
 * **Run Friends' Code** (the instance menu): whether trusted people in the instance may run their
 * code in this PetPlay: live patches, builds, evaluation (`classes/peerPatch.ts`) and the apps they
 * share (`petplay/sceneActors.ts`). It is as much as full control of this computer.
 *
 * The user allows it for the instance they are in. It ends when they join another one or PetPlay
 * stops, so it is kept in the hub's memory and never in the settings. The hub's own functions are
 * out of reach of other computers (`Remote.ts` delivers to actors only).
 *
 * The hub's thread uses {@link friendsCodeAllowed}; actors ask with {@link askFriendsCode}.
 */
import { PostMan, System } from "../submodules/stageforge/mod.ts";

/** What messages call it when it is off. */
export const FRIENDS_CODE_OFF = "Run Friends' Code is off";

/** One per hub; `petplayRemotePolicy` and the hub's functions use {@link hubFriendsCode}. */
export class FriendsCode {
  private instance: string | null = null;
  private allowedIn: string | null = null;

  /** `always`: for test nodes, which have no user to ask (`classes/peerNode.ts`). */
  constructor(public always = false) {}

  get allowed(): boolean {
    return this.always || (this.instance !== null && this.instance === this.allowedIn);
  }

  /**
   * The instance the user is in. Null, which is also what a restart of the VRChat mod looks like,
   * only suspends the permission: it is back if the next instance is the same one.
   */
  setInstance(instance: string | null): void {
    this.instance = instance;
    if (instance !== null && instance !== this.allowedIn) this.allowedIn = null;
  }

  /** Returns whether it is allowed now: never outside an instance. */
  allow(on: boolean): boolean {
    this.allowedIn = on ? this.instance : null;
    return this.allowed;
  }
}

export const hubFriendsCode = new FriendsCode();

/** In the hub's thread only: elsewhere this module's state is another one, which is always off. */
export const friendsCodeAllowed = (): boolean => hubFriendsCode.allowed;

/** For the hub's `functions`. */
export const friendsCodeFunctions = {
  FRIENDSCODE: (_payload: unknown): boolean => hubFriendsCode.allowed,
  SETFRIENDSCODE: (payload: { on: boolean }): boolean => hubFriendsCode.allow(payload?.on === true),
  /** From `peers`, whenever the user's instance changes. */
  FRIENDSCODEINSTANCE: (payload: { instanceId: string | null }): boolean => {
    hubFriendsCode.setInstance(payload?.instanceId ?? null);
    return hubFriendsCode.allowed;
  },
};

const askHub = (type: keyof typeof friendsCodeFunctions, payload: unknown = null) =>
  PostMan.PostMessage({ target: System, type, payload }, true) as Promise<boolean>;

/** Off when the hub cannot say. */
export const askFriendsCode = (): Promise<boolean> =>
  askHub("FRIENDSCODE").then((on) => on === true, () => false);

export const setFriendsCode = (on: boolean): Promise<boolean> => askHub("SETFRIENDSCODE", { on });

export const setFriendsCodeInstance = (instanceId: string | null): Promise<boolean> =>
  askHub("FRIENDSCODEINSTANCE", { instanceId });
