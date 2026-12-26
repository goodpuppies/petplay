/**
 * Actors run from source that draw their own scene (`petplay/sceneActors.ts`), with the plush in
 * `actors/fumo`: it runs in its own worker, a controller carries it, a save replaces it in place,
 * and a second `sceneActors` it is shared with runs a copy that follows it.
 *
 * Both ends are in this server, each with its own instance manager, so this covers everything but
 * the link between two machines. Run with `deno task playtest actors`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { type ActorId, PostMan, resolveActorId } from "../../submodules/stageforge/mod.ts";
import { ICON_CODEPOINTS } from "../../classes/environment/ui/icons.tsx";
import { wristButtons } from "../../classes/mods/contributions.ts";
import { modManagerTarget } from "../../classes/mods/webxrModShell.ts";
import { setSetting } from "../../classes/settings.ts";
import { aim, laserClick, squeeze } from "./lib/steps.ts";
import { ask, type Split, useSplit } from "./lib/split.ts";

type Status = {
  delegate: string;
  pose: { position: number[]; orientation: number[]; scale: number[] };
  worldKnown: boolean;
};
type Manager = {
  local: { id: string; actor: string; hash: string; error: string | null }[];
  remote: { id: string; actor: string | null; hash: string | null; error: string | null }[];
};
const INSTANCE = "playtest-actors";
/** World origin 2 m to the right and 1 m back, so world and room coordinates differ. */
const ORIGIN = [[1, 0, 0, 2], [0, 1, 0, 0], [0, 0, 1, 1]];

let split: Split;
let mine: ActorId, theirs: ActorId;
let managers: ActorId[] = [];
let dir = "";
let plush = "", copy = "";

const status = (actor: string) => ask<Status>(actor, "STATUS");
const list = (target: string) => ask<Manager>(target, "STATUS");
const position = async (actor: string) =>
  new THREE.Vector3().fromArray((await status(actor)).pose.position);
/** Where it is in the room. */
const inRoom = async (actor: string) => (await position(actor)).add(new THREE.Vector3(2, 0, 1));

async function sources() {
  return (await ask<{ sources: string[] }>(split.rig, "GETRIG")).sources;
}
async function edit(file: string, change: (text: string) => string) {
  const path = `${dir}/fumo/${file}`;
  await Deno.writeTextFile(path, change(await Deno.readTextFile(path)));
}
async function carry(ctx: PlaytestContext, by: number) {
  const at = await inRoom(plush);
  const from = new THREE.Vector3(0.15, 1.45, 0.2);
  aim(ctx, "right", at, from);
  await ctx.waitFor(() => split.focus("right") === "actor-fumo", "the laser is on the plush");
  await ctx.frames(5);
  squeeze(ctx, "right", true);
  await ctx.frames(20);
  // The same direction from further right: the plush moves with the hand.
  aim(
    ctx,
    "right",
    at.clone().add(new THREE.Vector3(by, 0, 0)),
    from.clone().add(
      new THREE.Vector3(by, 0, 0),
    ),
  );
  await ctx.frames(90);
  squeeze(ctx, "right", false);
  await ctx.frames(60);
}

/** Presses the app's tile on the wrist menu, wherever that is drawn. */
async function pressTile(ctx: PlaytestContext) {
  const glyph = String.fromCodePoint(ICON_CODEPOINTS.add);
  const find = async () => (await split.texts("chrome:")).find((t) => t.text === glyph);
  if (!await ctx.waitFor(find, "the wrist has the app's tile", 15_000)) return;
  const surface = (await split.surface("chrome:"))!;
  const at = (await find())!.at;
  await laserClick(ctx, at, "left", surface.normal.clone().multiplyScalar(0.4).add(at));
}

export const steps: PlaytestStep[] = [
  {
    name: "a-wrist-tile-starts-and-stops-an-app",
    run: async (ctx) => {
      await ctx.t.faceWristMenu();
      const started = await useSplit(ctx);
      if (!started) return;
      split = started;
      const manager = modManagerTarget()!;
      const server = (await PostMan.find("sceneActors"))!;
      await ask(manager, "LOADMOD", { dir: new URL("../../actors/fumo", import.meta.url).href });
      ctx.expect((await list(server)).local.length === 0, "loading it only adds the tile");
      const lit = () => wristButtons.get().find((button) => button.id === "fumo")?.active;
      await pressTile(ctx);
      await ctx.waitFor(async () => (await sources()).includes("actor-fumo"), "a press starts it");
      await ctx.waitFor(() => lit() === true, "its tile is lit");
      await pressTile(ctx);
      await ctx.waitFor(
        async () => !(await sources()).includes("actor-fumo"),
        "another press takes it away",
      );
      ctx.expect(lit() === false, "its tile is not lit");
      await pressTile(ctx);
      await ctx.waitFor(async () => (await list(server)).local.length === 1, "it starts again");
      const { actor } = (await list(server)).local[0]!;
      await ask(manager, "UNLOADMOD", { id: "fumo" });
      await ask(manager, "LOADMOD", { dir: new URL("../../actors/fumo", import.meta.url).href });
      await ctx.waitFor(() => lit() === true, "its tile is lit again after the mod restarts");
      await new Promise((resolve) => setTimeout(resolve, 7000));
      ctx.expect((await list(server)).local[0]?.actor === actor, "and it kept running");
      await ask(manager, "UNLOADMOD", { id: "fumo" });
      await ctx.waitFor(
        async () => (await list(server)).local.length === 0,
        "it goes with the mod",
        15_000,
      );
      ctx.expect(lit() === undefined, "and so does the tile");
    },
  },
  {
    name: "runs-from-source-in-its-own-actor",
    run: async (ctx) => {
      const started = await useSplit(ctx);
      if (!started) return;
      split = started;
      PostMan.PostMessage({ target: split.webxr, type: "WORLDORIGIN", payload: { m: ORIGIN } });
      dir = await Deno.makeTempDir({ prefix: "petplay-actors-" });
      await Deno.mkdir(`${dir}/fumo`);
      for (const file of ["actor.tsx", "play.ts", "fumo.bin"]) {
        await Deno.copyFile(
          new URL(`../../actors/fumo/${file}`, import.meta.url),
          `${dir}/fumo/${file}`,
        );
      }
      const create = async (path: string) =>
        resolveActorId(await PostMan.create(path, import.meta.url));
      managers = [
        await create("../../petplay/instanceManager.ts"),
        await create("../../petplay/instanceManager.ts"),
      ];
      mine = await create("../../petplay/sceneActors.ts");
      theirs = await create("../../petplay/sceneActors.ts");
      await ask(mine, "SETUP", { webxr: split.webxr, manager: managers[0] });
      await ask(theirs, "SETUP", { webxr: split.webxr, manager: managers[1] });
      const { actor } = await ask<{ actor: string }>(mine, "RUN", { dir: `${dir}/fumo` });
      plush = actor;
      await ctx.waitFor(
        async () => (await sources()).includes("actor-fumo"),
        "the renderer gets its scene",
      );
      const { scenes } = await ask<{ scenes: { sourceId: string; instances: number }[] }>(
        split.rig,
        "GETRIG",
      );
      ctx.expect(
        (scenes.find((scene) => scene.sourceId === "actor-fumo")?.instances ?? 0) > 0,
        `it draws something: ${JSON.stringify(scenes)}`,
      );
      const now = await status(plush);
      ctx.expect(now.worldKnown, "it knows the world's origin");
      const at = await inRoom(plush);
      ctx.expect(
        at.distanceTo(new THREE.Vector3(0, 1.4, 0)) < 1.6,
        `it starts in front of the user, at ${at.toArray()}`,
      );
    },
  },
  {
    name: "a-controller-carries-it",
    run: async (ctx) => {
      const before = await position(plush);
      await carry(ctx, 0.3);
      const moved = (await position(plush)).sub(before);
      ctx.expect(Math.abs(moved.x - 0.3) < 0.05, `moved 30 cm: ${moved.toArray()}`);
      aim(ctx, "right", new THREE.Vector3(0, 6, 0), new THREE.Vector3(0.15, 1.45, 0.2));
      await ctx.waitFor(
        async () => (await ask<{ scene: { sleeping: boolean } }>(plush, "STATUS")).scene.sleeping,
        "it sleeps when nothing points at it",
      );
    },
  },
  {
    name: "a-save-replaces-it-in-place",
    run: async (ctx) => {
      const before = await position(plush);
      const version = (await list(mine)).local[0]!.hash;
      // Structural: a new file, a new import and a new hook.
      await Deno.writeTextFile(`${dir}/fumo/tint.ts`, `export const TINT = "#ff8080";\n`);
      await edit(
        "actor.tsx",
        (text) =>
          `import { TINT } from "./tint.ts";\nimport { useState } from "react";\n` +
          text.replace("function Fumo() {", "function Fumo() {\n  const [tint] = useState(TINT);")
            .replace("<meshStandardMaterial", "<meshStandardMaterial color={tint}"),
      );
      await ctx.waitFor(
        async () => (await list(mine)).local[0]!.hash !== version,
        "the new version runs",
        15000,
      );
      const local = (await list(mine)).local[0]!;
      ctx.expect(local.actor === plush, "under the same actor id");
      ctx.expect((await position(plush)).distanceTo(before) < 1e-3, "where it was");

      for (
        const [what, reason, breakIt] of [
          [
            "that does not load",
            /nothing\.ts/,
            (text: string) => `import "./nothing.ts";\n${text}`,
          ],
          [
            "that throws while rendering",
            /broken plush/,
            (text: string) =>
              text.replace(
                "useState(TINT);",
                `useState(TINT);\n  throw new Error("broken plush");`,
              ),
          ],
        ] as const
      ) {
        const good = await Deno.readTextFile(`${dir}/fumo/actor.tsx`);
        await edit("actor.tsx", breakIt);
        await ctx.waitFor(
          async () => reason.test((await list(mine)).local[0]!.error ?? ""),
          `a version ${what} is reported`,
          20000,
        );
        ctx.expect(
          (await list(mine)).local[0]!.hash === local.hash,
          `${what}: the old one is kept`,
        );
        ctx.expect((await position(plush)).distanceTo(before) < 1e-3, `${what}: where it was`);
        await Deno.writeTextFile(`${dir}/fumo/actor.tsx`, good);
        await ctx.waitFor(
          async () => (await list(mine)).local[0]!.error === null,
          "putting it back clears the error",
        );
      }
      await ctx.waitFor(
        async () => (await sources()).includes("actor-fumo"),
        "it is drawn again",
      );
    },
  },
  {
    name: "people-it-is-shared-with-run-a-copy",
    run: async (ctx) => {
      await ask(managers[0]!, "SET_CONTEXT", { instanceId: INSTANCE, peers: [managers[1]] });
      await ask(managers[1]!, "SET_CONTEXT", { instanceId: INSTANCE, peers: [managers[0]] });
      await ask(mine, "SHARE", { id: "fumo", share: true });
      await ctx.waitFor(
        async () => /Peer Code Patches is off/.test((await list(theirs)).remote[0]?.error ?? ""),
        "nothing runs without permission",
      );
      ctx.expect((await list(theirs)).remote[0]!.actor === null, "no copy without permission");
      await ctx.waitFor(
        async () =>
          (await split.texts()).some(({ text }) => /shares the app|Peer Code Patches/.test(text)),
        "a notice says what to turn on",
      );
      setSetting("acceptPeerPatches", true);
      await ctx.waitFor(
        async () => (await list(theirs)).remote[0]?.actor != null,
        "a copy runs once it is allowed",
        15000,
      );
      copy = (await list(theirs)).remote[0]!.actor!;
      ctx.expect(
        (await position(copy)).distanceTo(await position(plush)) < 1e-3,
        "in the same place in the world",
      );
      await ctx.waitFor(async () => (await sources()).length >= 4, "the copy is drawn too");

      setSetting("acceptPeerPatches", false);
      await ctx.waitFor(
        async () => (await list(theirs)).remote[0]?.actor === null,
        "taking the permission back stops it",
        15000,
      );
      setSetting("acceptPeerPatches", true);
      await ctx.waitFor(
        async () => (await list(theirs)).remote[0]?.actor != null,
        "and giving it again starts it",
        15000,
      );
      copy = (await list(theirs)).remote[0]!.actor!;
    },
  },
  {
    name: "the-copy-follows-moves-and-versions",
    run: async (ctx) => {
      // Moved through the copy's own delegate, as its viewer's hand would: the owner accepts it.
      const before = await position(plush);
      await ask(copy, "BRING");
      await ctx.frames(30);
      const [a, b] = [await position(plush), await position(copy)];
      ctx.expect(a.distanceTo(b) < 1e-3, `both agree: ${a.toArray()} and ${b.toArray()}`);
      ctx.expect(a.distanceTo(before) > 0.05, "a viewer can move it");

      const version = (await list(mine)).local[0]!.hash;
      await Deno.writeTextFile(`${dir}/fumo/tint.ts`, `export const TINT = "#80ff80";\n`);
      await ctx.waitFor(
        async () => {
          const [here, there] = [(await list(mine)).local[0]!, (await list(theirs)).remote[0]!];
          return here.hash !== version && there.hash === here.hash;
        },
        "a save reaches the copy",
        20000,
      );
      ctx.expect((await list(theirs)).remote[0]!.actor === copy, "the copy keeps its actor id");
      ctx.expect((await position(copy)).distanceTo(a) < 1e-3, "and its place");
      await ask(plush, "BRING");
      await ctx.frames(30);
      ctx.expect(
        (await position(copy)).distanceTo(await position(plush)) < 1e-3,
        "it still follows after the owner was replaced",
      );
    },
  },
  {
    name: "people-play-with-it-together",
    run: async (ctx) => {
      type Play = {
        touches: number;
        touchedBy: string[];
        partying: boolean;
        heldBy: string | null;
      };
      const play = (actor: string) => ask<Play>(actor, "STATUS");
      await ask(plush, "BRING");
      await ctx.frames(30);
      const at = await inRoom(plush);
      const from = new THREE.Vector3(0.15, 1.45, 0.2);
      const touched = async () =>
        (await play(plush)).touchedBy.length + (await play(copy)).touchedBy.length;
      // With the laser, and with the hand in it.
      for (const hand of [from, at]) {
        const before = (await play(plush)).touches + (await play(copy)).touches;
        aim(ctx, "right", hand, hand === at ? from : at);
        await ctx.waitFor(
          () => /^(actor|peer)-/.test(split.focus("right") ?? ""),
          "the laser is on it",
        );
        await ctx.frames(5);
        ctx.t.input.right.trigger = true;
        await ctx.frames(5);
        ctx.t.input.right.trigger = false;
        await ctx.waitFor(
          async () => (await play(plush)).touches + (await play(copy)).touches === before + 2,
          "a trigger pets it, and both see that",
        );
      }
      ctx.expect(await touched() === 2, "by the same person");
      await ask(plush, "PET");
      await ask(copy, "PET");
      await ctx.waitFor(
        async () => (await play(plush)).partying && (await play(copy)).partying,
        "petted by both it jumps for both",
      );

      squeeze(ctx, "right", true);
      await ctx.frames(20);
      for (let i = 1; i <= 14; i++) {
        const by = new THREE.Vector3(0, i * 0.04, 0);
        aim(ctx, "right", at.clone().add(by), from.clone().add(by));
        await ctx.frames(1);
      }
      squeeze(ctx, "right", false);
      await ctx.waitFor(
        async () => (await inRoom(plush)).y < 0.4 && (await play(plush)).heldBy === null,
        "thrown, it falls to the floor",
        10_000,
      );
      await ctx.frames(30);
      ctx.expect(
        (await position(copy)).distanceTo(await position(plush)) < 1e-3,
        "both have it in the same place",
      );
    },
  },
  {
    name: "leaving-takes-the-copy-away",
    run: async (ctx) => {
      await ask(managers[1]!, "SET_CONTEXT", { instanceId: INSTANCE, peers: [] });
      await ctx.waitFor(async () => (await list(theirs)).remote.length === 0, "the copy is gone");
      await ctx.waitFor(
        async () => !(await sources()).some((id) => id.startsWith("peer-")),
        "nothing of it is drawn",
      );
      await ask(mine, "STOP", { id: "fumo" });
      await ctx.waitFor(
        async () => !(await sources()).includes("actor-fumo"),
        "stopping it removes it",
      );
      for (const id of [mine, theirs, ...managers]) await PostMan.shutdown(id);
      await Deno.remove(dir, { recursive: true });
    },
  },
];
