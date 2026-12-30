/**
 * Instance menu playtest (`mods/system/vrc/instanceMenu.tsx`): the wrist's Instance button opens the panel, which shows
 * the VRChat world from a made-up log and simulated PetPlay users in it. Trusting someone,
 * untrusting them (asked first), disconnecting and connecting again go through the `peers` actor,
 * and screens shared by the user and by others are listed, with a stop button and a volume.
 *
 * Run with `deno task playtest instance-menu`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { join } from "@std/path";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { peerTrustPromptStore } from "../../classes/environment/peerTrustPromptStore.ts";
import { ICON_CODEPOINTS } from "../../classes/environment/ui/icons.tsx";
import { isNodeShared, setSpatialNodeSharing } from "../../classes/environment/spatialGraph.ts";
import { editSpatialGraph, getSpatialGraph } from "../../classes/environment/workspaceLayoutStore.ts";
import type { PeerLink } from "../../classes/peerLinks.ts";
import { askFriendsCode } from "../../classes/friendsCode.ts";
import { getSetting } from "../../classes/settings.ts";
import type { PeerInfo } from "../../petplay/peers.ts";
import { type ActorId, PostMan } from "../../submodules/stageforge/mod.ts";
import { aim, laserClick, pill, rootDisplayId, steady, worldOf } from "./lib/steps.ts";

const usr = (n: number) => `usr_00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const WORLD = "wrld_00000000-0000-0000-0000-000000000001:12345";
const ALICE = usr(1);
let logDir = "";
const helpers: ActorId[] = [];

async function ask<T>(actor: string, type: string, payload: unknown = null): Promise<T> {
  const target = await PostMan.find(actor);
  if (!target) throw new Error(`no ${actor}`);
  return await PostMan.PostMessage({ target, type, payload }, true) as T;
}

/** Writes to the VRChat log the presence actor reads, and has it read that now. */
async function vrchatLogs(lines: string[]) {
  const stamp = "2026.12.26 12:00:00 Debug      -  ";
  await Deno.writeTextFile(
    join(logDir, "output_log_2026-12-26_12-00-00.txt"),
    lines.map((line) => `${stamp}${line}\n`).join(""),
    { append: true },
  );
  await ask("vrchatPresence", "CONFIGURE", { logDir });
}
const joins = (n: number, name: string) => `[Behaviour] OnPlayerJoined ${name} (${usr(n)})`;

/** Without the prompt that asks about them, which would be in front of the panel. */
async function meet(displayName: string, userId: string): Promise<PeerInfo> {
  const peer = await ask<PeerInfo>("peers", "SIMULATEPEER", {
    displayName,
    userId,
    about: { version: "v0.0.89", avatarGps: "works" },
  });
  peerTrustPromptStore.dismiss(peer.personId, peer.fingerprint);
  return peer;
}

function panel(ctx: PlaytestContext): THREE.Object3D | null {
  let found: THREE.Object3D | null = null;
  ctx.scene().traverse((object) => {
    if (object.userData?.vrcInstanceMenu === true) found = object;
  });
  return (found as THREE.Object3D | null)?.visible ? found : null;
}

const shows = (ctx: PlaytestContext, text: string) => {
  const root = panel(ctx);
  return root != null && ctx.textObject(root, text) != null;
};

/** Clicks the button `label` on the row that shows `row`. */
async function click(ctx: PlaytestContext, row: string, label: string): Promise<boolean> {
  const root = panel(ctx);
  if (!ctx.expect(root, "the instance menu is open")) return false;
  const button = pill(ctx, row, label, root!);
  if (!ctx.expect(button, `${row} has ${label}`)) return false;
  await steady(ctx, button!);
  await ctx.clickObject(button!, root!);
  return true;
}

async function pressWristButton(ctx: PlaytestContext) {
  await ctx.t.faceWristMenu();
  const glyph = () => ctx.textObject(ctx.scene(), String.fromCodePoint(ICON_CODEPOINTS.group));
  if (!await ctx.waitFor(glyph, "the wrist has an Instance button", 15_000)) return;
  await laserClick(ctx, worldOf(glyph()!).position);
  // Out of the way of the panel.
  ctx.t.input.right.position = [0.35, 0.9, -0.1];
  ctx.t.input.right.quaternion = [0, 0, 0, 1];
}

const alice = async () =>
  (await ask<PeerInfo[]>("peers", "LISTPEERS")).find((peer) => peer.displayName === "Alice");
const aliceLink = async () => {
  const peer = await alice();
  return (await ask<PeerLink[]>("peers", "PEERLINKS")).find((link) =>
    link.actorId === peer?.actorId
  )?.state;
};

export const steps: PlaytestStep[] = [
  {
    name: "open-outside-vrchat",
    run: async (ctx) => {
      logDir = await Deno.makeTempDir({ prefix: "petplay-instance-menu-" });
      await ctx.waitFor(() => PostMan.find("vrchatPresence"), "the VRChat mod runs", 15_000);
      // Not this computer's own VRChat.
      await ask("vrchatPresence", "CONFIGURE", { logDir });
      await pressWristButton(ctx);
      if (!await ctx.waitFor(() => panel(ctx), "the Instance button opens the menu")) return;
      await ctx.waitFor(
        () => shows(ctx, "You are not in a VRChat world"),
        "it says why nobody is in it",
      );
      ctx.expect(shows(ctx, "Nothing is shared"), "and that nothing is shared");
    },
  },
  {
    name: "people",
    run: async (ctx) => {
      await vrchatLogs([
        `User Authenticated: Me (${usr(99)})`,
        "[Behaviour] Entering Room: The Den",
        `[Behaviour] Joining ${WORLD}`,
        joins(99, "Me"),
      ]);
      await ctx.waitFor(() => shows(ctx, "The Den"), "the world's name shows");
      await ctx.waitFor(() => shows(ctx, "Nobody else is here"), "alone in it");
      await vrchatLogs([joins(1, "Alice"), joins(2, "Bob")]);
      await ctx.waitFor(() => shows(ctx, "Bob"), "people who join show up");
      ctx.expect(!shows(ctx, "Nobody else is here"), "and it no longer says nobody is here");
      await meet("Alice", ALICE);
      await ctx.waitFor(
        () => shows(ctx, "Not trusted yet"),
        "someone with PetPlay is told apart from the rest",
      );
      ctx.expect(shows(ctx, "You"), "the user's own row is marked");
      ctx.expect(shows(ctx, "3 people, 2 with PetPlay"), "and it counts them");
      const marks = () => {
        let count = 0;
        panel(ctx)?.traverseVisible((object) => {
          if (/1f415-200d-1f9ba$/.test(object.userData?.raythreeUiImage?.texture ?? "")) count++;
        });
        return count;
      };
      await ctx.waitFor(() => marks() === 2, "the service dog is next to those with PetPlay");
    },
  },
  {
    name: "trust",
    run: async (ctx) => {
      if (!await click(ctx, "Alice", "Trust")) return;
      await ctx.waitFor(
        async () => (await alice())?.trust === "trusted",
        "Trust trusts them",
      );
      // A simulated peer has no connection.
      await ctx.waitFor(() => shows(ctx, "Trusted, not connected"), "and the row says so");
      ctx.expect(shows(ctx, "v0.0.89, GPS on"), "with their version and avatar GPS");
    },
  },
  {
    name: "disconnect-and-connect",
    run: async (ctx) => {
      if (!await click(ctx, "Alice", "Disconnect")) return;
      await ctx.waitFor(() => shows(ctx, "Trusted, disconnected by you"), "Disconnect shows");
      ctx.expect((await alice())?.trust === "trusted", "and they stay trusted");
      ctx.expect(await aliceLink() === "disconnected", "peers has them disconnected");
      // Somebody joining looks at every peer again.
      await vrchatLogs([joins(3, "Cleo")]);
      await ctx.waitFor(() => shows(ctx, "Cleo"), "someone else joins");
      ctx.expect(await aliceLink() === "disconnected", "which does not connect them again");
      if (!await click(ctx, "Alice", "Connect")) return;
      await ctx.waitFor(() => shows(ctx, "Trusted, not connected"), "Connect undoes it");
      ctx.expect(await aliceLink() === "none", "in peers too");
    },
  },
  {
    name: "untrust-asks-first",
    run: async (ctx) => {
      if (!await click(ctx, "Alice", "Untrust")) return;
      if (!await ctx.waitFor(() => shows(ctx, "Untrust Alice?"), "Untrust asks first")) return;
      ctx.expect((await alice())?.trust === "trusted", "and does nothing yet");
      if (!await click(ctx, "Untrust Alice?", "Cancel")) return;
      await ctx.waitFor(() => !shows(ctx, "Untrust Alice?"), "Cancel goes back");
      ctx.expect((await alice())?.trust === "trusted", "with the trust kept");
      if (!await click(ctx, "Alice", "Untrust")) return;
      if (!await ctx.waitFor(() => shows(ctx, "Untrust Alice?"), "asked again")) return;
      if (!await click(ctx, "Untrust Alice?", "Yes, Untrust")) return;
      await ctx.waitFor(async () => (await alice())?.trust === "pending", "Yes takes it away");
      await ctx.waitFor(() => shows(ctx, "Not trusted yet"), "and the row says so");
      ctx.expect(
        peerTrustPromptStore.prompts().length === 0,
        "without the trust prompt asking about them right away",
      );
    },
  },
  {
    name: "changed-id",
    run: async (ctx) => {
      if (!await click(ctx, "Alice", "Trust")) return;
      await ctx.waitFor(async () => (await alice())?.trust === "trusted", "trusted again");
      await ask("peers", "CLEARSIMULATED");
      await meet("Alice", ALICE);
      if (
        !await ctx.waitFor(() => shows(ctx, "Their PetPlay ID changed"), "a new ID is pointed out")
      ) return;
      if (!await click(ctx, "Alice", "Trust New ID")) return;
      if (!await ctx.waitFor(() => shows(ctx, "Trust the new ID?"), "trusting it asks")) return;
      if (!await click(ctx, "Trust the new ID?", "Yes, Trust")) return;
      await ctx.waitFor(async () => (await alice())?.trust === "trusted", "and then trusts it");
    },
  },
  {
    name: "run-friends-code",
    run: async (ctx) => {
      const toggle = async () => {
        const root = panel(ctx);
        const title = root && ctx.textObject(root, "Run Friends' Code");
        if (!ctx.expect(title, "the instance menu has Run Friends' Code")) return;
        await laserClick(ctx, worldOf(title!).position);
      };
      ctx.expect(!await askFriendsCode(), "off to begin with");
      await toggle();
      await ctx.waitFor(askFriendsCode, "a press turns it on");
      await vrchatLogs(["[Behaviour] OnLeftRoom"]);
      await ctx.waitFor(async () => !await askFriendsCode(), "leaving the instance ends it");
      await ctx.waitFor(() => shows(ctx, "You are not in a VRChat world"), "the menu follows");
      const enter = (world: string) => [
        "[Behaviour] Entering Room: The Den",
        `[Behaviour] Joining ${world}`,
        joins(99, "Me"),
        joins(1, "Alice"),
      ];
      await vrchatLogs(enter(`${WORLD}6`));
      await ctx.waitFor(() => shows(ctx, "The Den"), "another instance");
      await ctx.settle();
      ctx.expect(!await askFriendsCode(), "where it is off");
      await toggle();
      await ctx.waitFor(askFriendsCode, "on again");
      await toggle();
      await ctx.waitFor(async () => !await askFriendsCode(), "and a second press turns it off");
      await vrchatLogs(["[Behaviour] OnLeftRoom", ...enter(WORLD)]);
      await ctx.waitFor(() => shows(ctx, "The Den"), "back in the first one");
    },
  },
  {
    name: "own-share",
    run: async (ctx) => {
      const id = rootDisplayId();
      if (!ctx.expect(id, "the layout has a display")) return;
      const node = () => {
        const found = getSpatialGraph()?.nodes[id!];
        return found?.kind === "display" ? found : null;
      };
      const name = node()!.workspaceOutputName ?? `Display ${node()!.ordinal}`;
      editSpatialGraph((graph) => setSpatialNodeSharing(graph, id!, { shared: true }));
      if (!await ctx.waitFor(() => shows(ctx, "You share it"), "a shared display is listed")) return;
      if (!await click(ctx, "You share it", "Stop")) return;
      await ctx.waitFor(() => node() && !isNodeShared(node()!), `Stop stops sharing ${name}`);
      await ctx.waitFor(() => shows(ctx, "Nothing is shared"), "and it leaves the list");
    },
  },
  {
    name: "others-shares",
    run: async (ctx) => {
      // A server without SteamVR has no householdDesktops of its own.
      const households = await PostMan.create(
        "../../petplay/householdDesktops.ts",
        import.meta.url,
      ) as ActorId;
      const share = await PostMan.create("./fixtures/sharingPeer.ts", import.meta.url) as ActorId;
      helpers.push(households, share);
      await PostMan.PostMessage({
        target: households,
        type: "ADDPEERSOURCE",
        payload: { source: share, proof: "test", label: "Alice" },
      }, true);
      if (!await ctx.waitFor(() => shows(ctx, "From Alice"), "Alice's screen is listed", 8000)) {
        return;
      }
      ctx.expect(shows(ctx, "DISPLAY1"), "by its name");
      ctx.expect(shows(ctx, "100%"), "with a volume, as it has sound");
      const slider = () => {
        let track: THREE.Object3D | null = null;
        panel(ctx)?.traverse((object) => {
          if (object.userData?.petplaySlider === true) track = object;
        });
        return track as THREE.Object3D | null;
      };
      if (!await ctx.waitFor(slider, "the volume is a slider")) return;
      await ctx.clickObject(slider()!, panel(ctx)!);
      await ctx.waitFor(
        () => Math.abs((getSetting("sharedSoundVolumes").Alice ?? 1) - 0.5) < 0.06,
        "clicking its middle sets half volume",
      );
      await ctx.waitFor(() => shows(ctx, "50%") || shows(ctx, "55%"), "and the slider shows it");
    },
  },
  {
    name: "scroll",
    run: async (ctx) => {
      const guests = Array.from({ length: 60 }, (_, i) => `Guest ${String(i).padStart(2, "0")}`);
      await vrchatLogs(guests.map((name, i) => joins(i + 10, name)));
      if (!await ctx.waitFor(() => shows(ctx, "Guest 20"), "many people show at once")) return;
      ctx.expect(!shows(ctx, "Guest 59"), "but not a full world");
      const root = panel(ctx)!;
      const at = worldOf(ctx.textObject(root, "Guest 08")!).position;
      const face = new THREE.Vector3(0, 0, 0.6).applyQuaternion(worldOf(root).quaternion);
      aim(ctx, "left", face.clone().add(at), at);
      await ctx.settle();
      const { left } = ctx.t.input;
      left.joystickY = -1;
      await ctx.waitFor(() => shows(ctx, "Guest 59"), "the thumbstick scrolls down to the last");
      ctx.expect(!shows(ctx, "Alice"), "and the first are out of view");
      left.joystickY = 1;
      await ctx.waitFor(() => shows(ctx, "Alice"), "and back up");
      left.joystickY = 0;
      const bars: THREE.Object3D[] = [];
      root.traverse((object) => {
        if (object.userData?.petplayScrollBar === true) bars.push(object);
      });
      const bar = bars[0];
      if (!ctx.expect(bar, "there is a scrollbar")) return;
      // Its thumb is at the top; pull it past the end.
      const from = bar!.localToWorld(new THREE.Vector3(0, 0.45, 0));
      const to = bar!.localToWorld(new THREE.Vector3(0, -0.45, 0));
      aim(ctx, "left", face.clone().add(from), from);
      await ctx.settle();
      left.trigger = true;
      await ctx.frames(3);
      ctx.expect(shows(ctx, "Alice"), "taking hold of the thumb moves nothing");
      for (let i = 1; i <= 10; i++) {
        const point = from.clone().lerp(to, i / 10);
        aim(ctx, "left", face.clone().add(point), point);
        await ctx.frames(2);
      }
      await ctx.waitFor(() => shows(ctx, "Guest 59"), "dragging it down reaches the last");
      left.trigger = false;
      await ctx.settle();
      ctx.t.parkLeftHand();
    },
  },
  {
    name: "closed-is-quiet",
    run: async (ctx) => {
      await pressWristButton(ctx);
      if (!await ctx.waitFor(() => !panel(ctx), "the Instance button closes it")) return;
      const texts = () => {
        const found: string[] = [];
        ctx.scene().traverse((object) => {
          if (object.userData?.vrcInstanceMenu !== true) return;
          object.traverse((child) => found.push(child.userData?.raythreeUiText?.text ?? ""));
        });
        return found.filter(Boolean).join("|");
      };
      await ctx.settle();
      const before = texts();
      await vrchatLogs(["[Behaviour] OnLeftRoom"]);
      await ctx.sleep(1500);
      ctx.expect(before !== "" && texts() === before, "closed, it does not follow the world");
      await pressWristButton(ctx);
      await ctx.waitFor(
        () => shows(ctx, "You are not in a VRChat world"),
        "opened again, it is up to date",
      );
      for (const helper of helpers.splice(0)) await PostMan.shutdown(helper);
      await ask("peers", "CLEARSIMULATED");
      await Deno.remove(logDir, { recursive: true });
    },
  },
];
