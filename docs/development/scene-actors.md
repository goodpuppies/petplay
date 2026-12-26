# Scene actors

An app in PetPlay's scene that is one folder of source: it hot reloads on save, and trusted people
in the same instance can run it too, from your source, with the same hot reload.

```sh
deno task actor run actors/fumo --share   # start it, and share it
deno task actor bring fumo                # put it in front of you
deno task actor share fumo | unshare fumo | stop fumo | list
```

It needs a PetPlay started with `--agent-repl` (`--port=` when that is not on 3987). `list` also
shows the errors of a version that did not start. What runs is not remembered over a restart.

The other person needs the same build of PetPlay, mutual trust in the instance, and **Peer Code
Patches** on (Settings): shared actors are your code running on their machine with PetPlay's
permissions. Their copy goes away when you unshare it, stop it, or leave.

## Writing one

A folder whose `actor.tsx` is the entry. It imports PetPlay through `@petplay/` and packages
PetPlay already has; everything else, assets too, is in the folder (256 files, 64 MB) and is read
relative to `import.meta.url`. For one object people can pick up:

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

`actors/fumo` is a complete example. The object's pose is in VRChat's world, so everyone sees it in
the same place; while no world position is known it is in room space.

`runObjectActor` only combines the parts, which can be used on their own:

- `classes/sceneActors/sceneSource.tsx`: draws React Three Fiber from any actor into the scene.
- `classes/sharedScene/displayDelegate.ts`: a pose that has one owner and that others can grab.
- Stageforge: `PostMan.create` and `PostMan.replace` take an `ActorSource` (files as data), so an
  actor can be started or replaced from source that came over the network.

`petplay/sceneActors.ts` runs any actor that answers `START` and `SETOWNER`
(`classes/sceneActors/protocol.ts`).

## Limits

- Only the pose is shared; other state of the app is not.
- The actor draws in the headset, not in the desktop view or in recordings of it.

## Tests

`deno task playtest actors` (one server) and `deno test -A tests/actors` (two processes over Iroh).
