/**
 * Actors run from source that draw their own scene (`petplay/sceneActors.ts`), with
 * `mods/apps/cube`: it runs in its own worker, a controller carries it, a save replaces it in place,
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
import { setFriendsCode, setFriendsCodeInstance } from "../../classes/friendsCode.ts";
import { aim, laserClick, squeeze } from "./lib/steps.ts";
import { ask, type Split, useSplit } from "./lib/split.ts";

type Status = {
  pose: { position: number[]; orientation: number[]; scale: number[] };
  worldKnown: boolean;
  shared: { color: string };
  people: string[];
  heldBy: string | null;
  lockedMarks: number;
};
type Manager = {
  local: { id: string; actor: string; hash: string; error: string | null }[];
  remote: {
    id: string;
    actor: string | null;
    hash: string | null;
    dismissed: boolean;
    error: string | null;
  }[];
};
const INSTANCE = "playtest-actors";
/** World origin 2 m to the right and 1 m back, so world and room coordinates differ. */
const ORIGIN = [[1, 0, 0, 2], [0, 1, 0, 0], [0, 0, 1, 1]];

let split: Split;
let mine: ActorId, theirs: ActorId;
let managers: ActorId[] = [];
let dir = "";
let cube = "", copy = "";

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
  const path = `${dir}/cube/${file}`;
  await Deno.writeTextFile(path, change(await Deno.readTextFile(path)));
}
async function carry(ctx: PlaytestContext, by: number) {
  const at = await inRoom(cube);
  const from = new THREE.Vector3(0.15, 1.45, 0.2);
  aim(ctx, "right", at, from);
  await ctx.waitFor(() => split.focus("right") === "actor-cube", "the laser is on the cube");
  await ctx.frames(5);
  squeeze(ctx, "right", true);
  await ctx.frames(20);
  // The same direction from further right: the cube moves with the hand.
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

/** Holds it with the laser, resizes it with the trigger until it is tiny, and lets go. */
async function shrink(ctx: PlaytestContext, source: RegExp) {
  const at = await inRoom(cube);
  const from = new THREE.Vector3(0.15, 1.45, 0.2);
  aim(ctx, "right", from, at);
  await ctx.waitFor(() => source.test(split.focus("right") ?? ""), `the laser is on ${source}`);
  await ctx.frames(5);
  squeeze(ctx, "right", true);
  await ctx.frames(20);
  ctx.t.input.right.trigger = true;
  await ctx.frames(10);
  // Further from it is smaller: 0.7 m makes it an eighth.
  const back = from.clone().sub(at).normalize();
  for (let i = 1; i <= 20; i++) {
    aim(ctx, "right", from.clone().addScaledVector(back, i * 0.035), at);
    await ctx.frames(2);
  }
  await ctx.frames(60);
  squeeze(ctx, "right", false);
  ctx.t.input.right.trigger = false;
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
      await ask(manager, "LOADMOD", { dir: new URL("../../mods/apps/cube", import.meta.url).href });
      ctx.expect((await list(server)).local.length === 0, "loading it only adds the tile");
      const lit = () => wristButtons.get().find((button) => button.id === "cube")?.active;
      await pressTile(ctx);
      await ctx.waitFor(async () => (await sources()).includes("actor-cube"), "a press starts it");
      await ctx.waitFor(() => lit() === true, "its tile is lit");
      await pressTile(ctx);
      await ctx.waitFor(
        async () => !(await sources()).includes("actor-cube"),
        "another press takes it away",
      );
      ctx.expect(lit() === false, "its tile is not lit");
      await pressTile(ctx);
      await ctx.waitFor(async () => (await list(server)).local.length === 1, "it starts again");
      const { actor } = (await list(server)).local[0]!;
      await ask(manager, "UNLOADMOD", { id: "cube" });
      await ask(manager, "LOADMOD", { dir: new URL("../../mods/apps/cube", import.meta.url).href });
      await ctx.waitFor(() => lit() === true, "its tile is lit again after the mod restarts");
      await new Promise((resolve) => setTimeout(resolve, 7000));
      ctx.expect((await list(server)).local[0]?.actor === actor, "and it kept running");
      await ask(manager, "UNLOADMOD", { id: "cube" });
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
      await Deno.mkdir(`${dir}/cube`);
      const source = new URL("../../mods/apps/cube/", import.meta.url);
      for await (const { name, isFile } of Deno.readDir(source)) {
        if (isFile) await Deno.copyFile(new URL(name, source), `${dir}/cube/${name}`);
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
      const { actor } = await ask<{ actor: string }>(mine, "RUN", { dir: `${dir}/cube` });
      cube = actor;
      await ctx.waitFor(
        async () => (await sources()).includes("actor-cube"),
        "the renderer gets its scene",
      );
      const { scenes } = await ask<{ scenes: { sourceId: string; instances: number }[] }>(
        split.rig,
        "GETRIG",
      );
      ctx.expect(
        (scenes.find((scene) => scene.sourceId === "actor-cube")?.instances ?? 0) > 0,
        `it draws something: ${JSON.stringify(scenes)}`,
      );
      const now = await status(cube);
      ctx.expect(now.worldKnown, "it knows the world's origin");
      const at = await inRoom(cube);
      ctx.expect(
        at.distanceTo(new THREE.Vector3(0, 1.4, 0)) < 1.6,
        `it starts in front of the user, at ${at.toArray()}`,
      );
    },
  },
  {
    name: "two-hands-cannot-make-it-larger-than-the-limit",
    run: async (ctx) => {
      await ask(cube, "BRING");
      await ctx.frames(60);
      const at = await inRoom(cube);
      const hands = (apart: number) => {
        for (const [hand, side] of [["left", -1], ["right", 1]] as const) {
          const from = at.clone().add(new THREE.Vector3(side * apart, 0, 0));
          aim(ctx, hand, from, from.clone().add(new THREE.Vector3(0, 0, -1)));
        }
      };
      hands(0.05);
      await ctx.waitFor(
        () => split.focus("left") === "actor-cube" && split.focus("right") === "actor-cube",
        `both are in it: ${split.focus("left")}, ${split.focus("right")}`,
      );
      await ctx.frames(5);
      squeeze(ctx, "left", true);
      squeeze(ctx, "right", true);
      await ctx.frames(20);
      // 60 times as far apart would be 12 m.
      for (let i = 1; i <= 40; i++) {
        hands(0.05 + (i / 40) * 2.95);
        await ctx.frames(2);
      }
      await ctx.frames(120);
      const size = async () => (await status(cube)).pose.scale[0]! * 0.2;
      const held = await size();
      ctx.expect(Math.abs(held - 8) < 0.05, `8 m while held: ${held}`);
      squeeze(ctx, "left", false);
      squeeze(ctx, "right", false);
      await ctx.frames(60);
      const after = await size();
      ctx.expect(Math.abs(after - 8) < 0.05, `and when let go: ${after}`);
      ctx.t.parkLeftHand();
      await ask(cube, "BRING");
      await ctx.frames(60);
    },
  },
  {
    name: "a-controller-carries-it",
    run: async (ctx) => {
      const before = await position(cube);
      await carry(ctx, 0.3);
      const moved = (await position(cube)).sub(before);
      ctx.expect(Math.abs(moved.x - 0.3) < 0.05, `moved 30 cm: ${moved.toArray()}`);
      aim(ctx, "right", new THREE.Vector3(0, 6, 0), new THREE.Vector3(0.15, 1.45, 0.2));
      await ctx.waitFor(
        async () => (await ask<{ scene: { sleeping: boolean } }>(cube, "STATUS")).scene.sleeping,
        "it sleeps when nothing points at it",
      );
    },
  },
  {
    name: "a-save-replaces-it-in-place",
    run: async (ctx) => {
      const before = await position(cube);
      const version = (await list(mine)).local[0]!.hash;
      // Structural: a new file, a new import and a new hook.
      await Deno.writeTextFile(`${dir}/cube/tint.ts`, `export const TINT = "#ff8080";\n`);
      await edit(
        "actor.tsx",
        (text) =>
          `import { TINT } from "./tint.ts";\nimport { useState } from "react";\n` +
          text.replace("function Cube() {", "function Cube() {\n  const [tint] = useState(TINT);")
            .replace("<meshStandardMaterial", "<meshStandardMaterial color={tint}"),
      );
      await ctx.waitFor(
        async () => (await list(mine)).local[0]!.hash !== version,
        "the new version runs",
        15000,
      );
      const local = (await list(mine)).local[0]!;
      ctx.expect(local.actor === cube, "under the same actor id");
      ctx.expect((await position(cube)).distanceTo(before) < 1e-3, "where it was");

      for (
        const [what, reason, breakIt] of [
          [
            "that does not load",
            /nothing\.ts/,
            (text: string) => `import "./nothing.ts";\n${text}`,
          ],
          [
            "that throws while rendering",
            /broken cube/,
            (text: string) =>
              text.replace(
                "useState(TINT);",
                `useState(TINT);\n  throw new Error("broken cube");`,
              ),
          ],
        ] as const
      ) {
        const good = await Deno.readTextFile(`${dir}/cube/actor.tsx`);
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
        ctx.expect((await position(cube)).distanceTo(before) < 1e-3, `${what}: where it was`);
        await Deno.writeTextFile(`${dir}/cube/actor.tsx`, good);
        await ctx.waitFor(
          async () => (await list(mine)).local[0]!.error === null,
          "putting it back clears the error",
        );
      }
      await ctx.waitFor(
        async () => (await sources()).includes("actor-cube"),
        "it is drawn again",
      );
    },
  },
  {
    name: "people-it-is-shared-with-run-a-copy",
    run: async (ctx) => {
      await ask(managers[0]!, "SET_CONTEXT", { instanceId: INSTANCE, peers: [managers[1]] });
      await ask(managers[1]!, "SET_CONTEXT", { instanceId: INSTANCE, peers: [managers[0]] });
      await ask(mine, "SHARE", { id: "cube", share: true });
      await ctx.waitFor(
        async () => /Run Friends' Code is off/.test((await list(theirs)).remote[0]?.error ?? ""),
        "nothing runs without permission",
      );
      ctx.expect((await list(theirs)).remote[0]!.actor === null, "no copy without permission");
      await ctx.waitFor(
        async () =>
          (await split.texts()).some(({ text }) => /shares the app|Run Friends' Code/.test(text)),
        "a notice says what to turn on",
      );
      await setFriendsCodeInstance(INSTANCE);
      await setFriendsCode(true);
      await ctx.waitFor(
        async () => (await list(theirs)).remote[0]?.actor != null,
        "a copy runs once it is allowed",
        15000,
      );
      copy = (await list(theirs)).remote[0]!.actor!;
      ctx.expect(
        (await position(copy)).distanceTo(await position(cube)) < 1e-3,
        "in the same place in the world",
      );
      await ctx.waitFor(async () => (await sources()).length >= 4, "the copy is drawn too");

      await setFriendsCode(false);
      await ctx.waitFor(
        async () => (await list(theirs)).remote[0]?.actor === null,
        "taking the permission back stops it",
        15000,
      );
      await setFriendsCode(true);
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
      // Moved through the copy's own state, as its viewer's hand would: the owner accepts it.
      const before = await position(cube);
      await ask(copy, "BRING");
      await ctx.frames(30);
      const [a, b] = [await position(cube), await position(copy)];
      ctx.expect(a.distanceTo(b) < 1e-3, `both agree: ${a.toArray()} and ${b.toArray()}`);
      ctx.expect(a.distanceTo(before) > 0.05, "a viewer can move it");

      const version = (await list(mine)).local[0]!.hash;
      await Deno.writeTextFile(`${dir}/cube/tint.ts`, `export const TINT = "#80ff80";\n`);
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
      await ask(cube, "BRING");
      await ctx.frames(30);
      ctx.expect(
        (await position(copy)).distanceTo(await position(cube)) < 1e-3,
        "it still follows after the owner was replaced",
      );
    },
  },
  {
    name: "a-press-changes-its-colour-for-everyone",
    run: async (ctx) => {
      const colors = async () => [
        (await status(cube)).shared.color,
        (await status(copy)).shared.color,
      ];
      ctx.expect((await colors()).join() === "hotpink,hotpink", `both begin the same`);
      ctx.expect((await status(cube)).people.length === 2, "both know who is there");
      const press = async () => {
        const from = new THREE.Vector3(0.15, 1.45, 0.2);
        aim(ctx, "right", from, await inRoom(cube));
        await ctx.waitFor(
          () => /^(actor-cube|peer-)/.test(split.focus("right") ?? ""),
          "the laser is on it",
        );
        await ctx.frames(5);
        ctx.t.input.right.trigger = true;
        await ctx.frames(5);
        ctx.t.input.right.trigger = false;
        await ctx.frames(5);
      };
      await press();
      await ctx.waitFor(async () => (await colors()).join() === "gold,gold", "gold for both");
      const version = (await list(mine)).local[0]!.hash;
      await edit("tint.ts", (text) => `${text}// again\n`);
      await ctx.waitFor(
        async () => {
          const [here, there] = [(await list(mine)).local[0]!, (await list(theirs)).remote[0]!];
          return here.hash !== version && there.hash === here.hash;
        },
        "a save",
        20000,
      );
      ctx.expect((await colors()).join() === "gold,gold", "keeps it");
      await press();
      await ctx.waitFor(
        async () => (await colors()).join() === "deepskyblue,deepskyblue",
        "and the next press goes on from there",
      );
    },
  },
  {
    name: "taking-it-from-someones-hand-shows-a-lock",
    run: async (ctx) => {
      await ask(cube, "BRING");
      await ctx.frames(60);
      // The owner's scene steps back, so that the laser hits the copy; its owner has it in hand.
      PostMan.PostMessage({
        target: split.webxr,
        type: "REMOVESCENESOURCE",
        payload: { sourceId: "actor-cube" },
      });
      await ask(cube, "EVALJS", { code: `state.place.hold("pose")` });
      await ctx.waitFor(async () => (await status(copy)).heldBy !== null, "the copy knows");
      const name = (await status(copy)).heldBy!;
      const before = await position(copy);
      const at = await inRoom(cube);
      const from = new THREE.Vector3(0.15, 1.45, 0.2);
      aim(ctx, "right", from, at);
      await ctx.waitFor(() => /^peer-/.test(split.focus("right") ?? ""), "the laser is on it");
      await ctx.frames(5);
      const glyph = String.fromCodePoint(ICON_CODEPOINTS.lock);
      const lock = async () => (await split.texts("peer-")).find((t) => t.text === glyph);
      ctx.expect(!await lock(), "no lock before");
      squeeze(ctx, "right", true);
      await ctx.waitFor(async () => !!(await lock()), "a lock appears");
      const low = (await lock())!.at.clone();
      ctx.expect((await split.texts("peer-")).some((t) => t.text === name), `with ${name}`);
      ctx.expect(low.distanceTo(at) < 0.35, `where the laser is: ${low.toArray()}`);
      // Pulling at it does nothing.
      aim(
        ctx,
        "right",
        from.clone().add(new THREE.Vector3(0.3, 0, 0)),
        at.clone().add(new THREE.Vector3(0.3, 0, 0)),
      );
      const seen: { y: number; alpha: number }[] = [];
      await ctx.waitFor(async () => {
        const now = await lock();
        if (now) seen.push({ y: now.at.y, alpha: now.alpha });
        return !now;
      }, "the lock is gone after a moment");
      const last = seen.at(-1)!;
      ctx.expect(last.y > low.y + 0.03, `it floated up: ${low.y} to ${last.y}`);
      ctx.expect(seen[0]!.alpha > 0.7, `clear at first: ${seen[0]!.alpha}`);
      ctx.expect(last.alpha < 0.3, `and faded away: ${seen.map((s) => s.alpha.toFixed(2))}`);
      ctx.expect((await position(copy)).distanceTo(before) < 1e-3, "and the cube stays");
      ctx.expect((await status(copy)).heldBy === name, "in the hand it was in");
      ctx.expect((await status(copy)).lockedMarks === 0, "all of it");
      squeeze(ctx, "right", false);
      await ask(cube, "EVALJS", { code: `state.place.release("pose")` });
      await ctx.waitFor(async () => (await status(copy)).heldBy === null, "and it is free again");
    },
  },
  {
    name: "shrunk-away-it-is-gone-for-the-viewer-or-for-everyone",
    run: async (ctx) => {
      await ask(cube, "BRING");
      await ctx.frames(60);
      const before = (await status(cube)).pose;
      // Both are in the same place here, so the owner's scene steps back for the laser to hit the copy.
      PostMan.PostMessage({
        target: split.webxr,
        type: "REMOVESCENESOURCE",
        payload: { sourceId: "actor-cube" },
      });
      await shrink(ctx, /^peer-/);
      await ctx.waitFor(
        async () => (await list(theirs)).remote[0]?.dismissed === true,
        "a viewer who shrinks it hides it",
      );
      await ctx.waitFor(async () => (await list(theirs)).remote[0]?.actor === null, "for them");
      const after = (await status(cube)).pose;
      ctx.expect((await list(mine)).local.length === 1, "its owner still has it");
      ctx.expect(
        Math.abs(after.scale[0]! - before.scale[0]!) < 1e-3,
        `in its earlier size: ${after.scale[0]}`,
      );
      ctx.expect(
        new THREE.Vector3(...after.position as [number, number, number])
          .distanceTo(new THREE.Vector3(...before.position as [number, number, number])) < 1e-2,
        `and place: ${after.position}`,
      );

      await ask(mine, "STOP", { id: "cube" });
      await ctx.waitFor(async () => (await list(theirs)).remote.length === 0, "it is stopped");
      cube = (await ask<{ actor: string }>(mine, "RUN", { dir: `${dir}/cube` })).actor;
      await ctx.waitFor(async () => (await sources()).includes("actor-cube"), "a new one is drawn");
      await ctx.frames(60);
      await shrink(ctx, /^actor-cube$/);
      await ctx.waitFor(async () => (await list(mine)).local.length === 0, "its owner removes it");
      await ctx.waitFor(
        async () => !(await sources()).includes("actor-cube"),
        "and it is not drawn",
      );
      cube = (await ask<{ actor: string }>(mine, "RUN", { dir: `${dir}/cube`, share: true }))
        .actor;
      await ctx.waitFor(
        async () => (await list(theirs)).remote[0]?.actor != null,
        "a new one",
        15000,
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
      await ask(mine, "STOP", { id: "cube" });
      await ctx.waitFor(
        async () => !(await sources()).includes("actor-cube"),
        "stopping it removes it",
      );
      for (const id of [mine, theirs, ...managers]) await PostMan.shutdown(id);
      await Deno.remove(dir, { recursive: true });
    },
  },
];
