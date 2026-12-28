# Scene actors

An app in PetPlay's scene that is one folder of source: it hot reloads on save, and trusted people
in the same instance can run it too, from your source, with the same hot reload.

```sh
deno task actor serve apps/cube         # a tile on the wrist menu starts and shares it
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
deno task actor run apps/cube --share
deno task actor bring cube                # put it in front of you
deno task actor share cube | unshare cube | stop cube | list
```

These need a PetPlay started with `--agent-repl` (`--port=` when that is not on 3987). `list` also
shows the errors of a version that did not start. What runs is not remembered over a restart.

The other person needs a PetPlay that has scene actors, mutual trust in the instance, and **Peer
Code Patches** on (Settings): shared actors are your code running on their machine with PetPlay's
permissions. With the setting off they get a notice that someone shares an app. Their copy goes away
when you unshare it, stop it, or leave, and when they turn the setting off.

## Writing one

A folder whose `actor.tsx` is the entry. It imports PetPlay through `@petplay/` and packages PetPlay
already has; everything else, assets too, is in the folder (256 files, 64 MB) and is read relative
to `import.meta.url`. For one object people can pick up:

```tsx
import { runObjectActor } from "@petplay/classes/sceneActors/objectActor.tsx";

function Cube() {
  return (
    <mesh>
      <boxGeometry args={[0.2, 0.2, 0.2]} />
      <meshStandardMaterial color="hotpink" />
    </mesh>
  );
}

runObjectActor({ name: "cube", size: [0.2, 0.2, 0.2], View: Cube });
```

That is `apps/cube`, whose folder is a start for your own; an app can be in a repository of its own
just as well (dotfiles, `node_modules` and `*.test.ts` are not sent to anyone). The object's pose is
in VRChat's world, so everyone sees it in the same place; while no world position is known it is in
room space.

`runObjectActor` only combines the parts, which can be used on their own:

- `classes/sceneActors/sceneSource.tsx`: draws React Three Fiber from any actor into the scene.
- `classes/sharedScene/displayDelegate.ts`: a pose that has one owner and that others can grab.
- Stageforge: `PostMan.create` and `PostMan.replace` take an `ActorSource` (files as data), so an
  actor can be started or replaced from source that came over the network.

`petplay/sceneActors.ts` runs any actor that answers `START` and `SETOWNER`
(`classes/sceneActors/protocol.ts`).

## Shared objects

`SharedObject` (which `runObjectActor` uses) does this for every app:

- **Space:** the pose is in VRChat's world, in metres. A copy is hidden while PetPlay does not know
  where its user is in the world, and after 8 seconds they are told why.
- **Who:** everyone it is shared with can move and resize it, one person at a time. Someone who
  drops out loses their hold after 1.5 seconds.
- **Size:** at most 4 m, or its own size if that is more.
- **Going away:** shrunk below 10 cm it shows the red delete sign, and letting go takes it away, as
  with PetPlay's windows. Its owner takes it away for everyone. Anyone else hides it for themselves
  until it is shared again, and it returns to its earlier place and size for the others. This
  gesture is meant to become "minimize", so do not build on it deleting things. Make the box at
  least 13 cm along its longest side, or any resize counts as shrinking it away.
- **Leaving:** it goes when its owner leaves, and does not come back after a restart.

The rest is up to the app:

- What changes the object is shared (a song is on); what changes how one person experiences it is
  theirs (its volume).
- Send what happened ("petted", "the song began 12 s ago") and let every copy animate it, in a way
  that someone who joins later catches up with.
- No sound until someone starts it, quieter with distance, and with a volume.
- No frames while nothing moves (`scene.wake`).
- Keep the state over a hot reload (`__SNAPSHOT__`, `__RESTORE__`).

## Limits

- Only the pose is shared; other state of the app is not.
- The actor draws in the headset, not in the desktop view or in recordings of it.

## Tests

`deno task playtest actors` (one server, with the wrist tile) and `deno test -A tests/actors` (two
processes over Iroh).
