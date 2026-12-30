# Scene actors

An app in PetPlay's scene that is one folder of source: it hot reloads on save, and trusted people
in the same instance can run it too, from your source, with the same hot reload.

```sh
deno task actor serve mods/apps/cube         # a tile on the wrist menu starts and shares it
```

`serve` offers the app to every PetPlay on this computer, release builds too, over the loopback
[mod discovery](../modding/README.md), so **User Mods** has to be on. Ctrl+C takes the app away, a
few seconds later: a mod that is only restarted keeps its app running. The tile comes from the
folder's `mod.json` and `mod.ts`, which only calls `mod.addApp({ icon, tooltip })`. Apps are not
part of a release build.

While it runs, edit the folder and save: the new version replaces the old one in place, for you and
for everyone who has a copy, without anyone updating PetPlay. A version that does not start leaves
the old one running and says why.

Without the wrist menu:

```sh
deno task actor run mods/apps/cube --share
deno task actor bring cube                # put it in front of you
deno task actor share cube | unshare cube | stop cube | list
```

These need a PetPlay started with `--agent-repl` (`--port=` when that is not on 3987). `list` also
shows the errors of a version that did not start. What runs is not remembered over a restart.

The other person needs a PetPlay that has scene actors, mutual trust in the instance, and **Run
Friends' Code** on (the Instance menu): shared actors are your code running on their machine with PetPlay's
permissions. With the setting off they get a notice that someone shares an app. Their copy goes away
when you unshare it, stop it, or leave, and when they turn the setting off.

## Writing one

A folder whose `actor.tsx` is the entry. It imports PetPlay through `@petplay/` and packages PetPlay
already has; everything else, assets too, is in the folder (256 files, 64 MB) and is read relative
to `import.meta.url`. For one object people can pick up:

```tsx
import { runObjectActor } from "@petplay/classes/sceneActors/objectActor.tsx";
import { pressable } from "@petplay/classes/sceneActors/pressable.ts";
import { sharedState } from "@petplay/classes/sceneActors/sharedState.ts";

const SIZE = [0.2, 0.2, 0.2] as const;
/** Each colour, and the one after it. */
const NEXT = { hotpink: "gold", gold: "deepskyblue", deepskyblue: "hotpink" } as const;
type Color = keyof typeof NEXT;

const shared = sharedState({ color: "hotpink" as Color });

function Cube() {
  const { color } = shared.use();
  return (
    <mesh {...pressable(() => shared.set({ color: NEXT[color] }))}>
      <boxGeometry args={[...SIZE]} />
      <meshStandardMaterial color={color} />
    </mesh>
  );
}

runObjectActor({ name: "cube", size: SIZE, View: Cube, shared });
```

That is `mods/apps/cube`, whose folder is a start for your own; an app can be in a repository of its own
just as well (dotfiles, `node_modules` and `*.test.ts` are not sent to anyone). The object's pose is
in VRChat's world, so everyone sees it in the same place; while no world position is known it is in
room space.

`runObjectActor` only combines the parts, which can be used on their own
([what it does, step by step](shared-apps.md)):

- `classes/sceneActors/sceneSource.tsx`: draws React Three Fiber from any actor into the scene.
- `classes/sceneActors/sharedState.ts`: [state that everyone has the same of](shared-state.md).
- `classes/sceneActors/sharedPlace.ts`: where something is and who holds it, made of shared state.
- `classes/sceneActors/pressable.ts`: things that react to the laser and the trigger.
- `classes/sceneActors/lockedMark.tsx`: the 🔒 for "someone else has this".
- Stageforge: `PostMan.create` and `PostMan.replace` take an `ActorSource` (files as data), so an
  actor can be started or replaced from source that came over the network.

`petplay/sceneActors.ts` runs any actor that answers `START` and `SETOWNER`
(`classes/sceneActors/protocol.ts`).

## Shared objects

`SharedObject` (which `runObjectActor` uses) puts the app in a
[`GrabBox`](../modding/README.md#everything-goes-in-a-grabbox), so it is moved, resized and shrunk
away like everything else in PetPlay. What it adds is what that means between people:

- **Space:** the pose is in VRChat's world, in metres. A copy is hidden while PetPlay does not know
  where its user is in the world, and after 8 seconds they are told why.
- **Who:** everyone it is shared with can move and resize it, one person at a time. Anyone else who reaches
  for it gets a 🔒 with that person's name. Someone who
  drops out loses their hold after 1.5 seconds.
- **Shrinking it away:** its owner takes it away for everyone. Anyone else hides it for themselves
  until it is shared again, and it returns to its earlier place and size for the others.
- **Leaving:** it goes when its owner leaves, and does not come back after a restart.

The rest is up to the app:

- What changes the object is shared (a song is on); what changes how one person experiences it is
  theirs (its volume).
- Share what it is ("the song began at this time") as state, which someone who joins later gets too, and
  what happens ("petted") as an event, and let every copy animate it
  ([which one to use](shared-state.md#which-one-do-i-need)).
- No sound until someone starts it, quieter with distance, and with a volume.
- No frames while nothing moves (`scene.wake`).

## Limits

- Everyone needs a PetPlay that has what the app uses. On an older one it does not start, and its owner
  gets a notice.
- The actor draws in the headset, not in the desktop view or in recordings of it.

## Tests

`deno task playtest actors` (one server, with the wrist tile) and `deno test -A tests/actors` (two
processes over Iroh).
