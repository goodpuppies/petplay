# Shared apps, under the hood

What really happens when you run the 20 lines of [`mods/apps/cube`](../../mods/apps/cube/actor.tsx)
and a friend picks the cube up. To write and run one, start with [scene actors](scene-actors.md); for
the network below all this, see [how multiplayer works](../networking.md).

## The one thing to know

**Nobody streams the cube to anybody.** Your friend gets your source code and runs a second cube on
their computer. The two are separate programs that agree on one thing: the **pose**, which is
position, rotation and size, and who holds it.

```mermaid
flowchart LR
  subgraph You
    A1["cube app<br/>draws a pink box"] --- D["displayDelegate<br/>the real pose"]
  end
  subgraph Friend
    A2["the same code<br/>draws its own pink box"] --- R["displayReplica<br/>a copy of the pose"]
  end
  D <==>|"pose, grabs"| R
```

So everything else in an app is **separate for each person**:

```tsx
function Cube() {
  const [color, setColor] = useState("hotpink"); // Yours alone: a friend's cube stays pink.
```

## What the short version hides

The cube calls `runObjectActor({ name, size, View })`. That turns the file into an actor, a program
in its own worker, made of these parts:

```mermaid
flowchart TB
  subgraph W["The cube's worker"]
    ROA["runObjectActor<br/>objectActor.tsx"]
    SS["createSceneSource<br/>its own 3D scene, rays in, frames out<br/>sceneSource.tsx"]
    WS["WorldSpace<br/>places children in VRChat's world"]
    SO["SharedObject<br/>hands to pose, pose to screen<br/>sharedObject.tsx"]
    GB["GrabBox<br/>grab, resize, shrink away"]
    V["your View"]
    DD["displayDelegate or displayReplica<br/>displayDelegate.ts"]
  end
  ROA --> SS --> WS --> SO --> GB --> V
  ROA --> DD
  SO <--> DD
  SA["sceneActors<br/>starts, reloads, shares"] <-->|"START, SETOWNER, STATUS"| ROA
  WX["webxr<br/>PetPlay's scene"] <-->|"controllers, world origin"| SS
  SS -->|"what to draw"| RO["renderer"]
```

| Part | What it does |
| --- | --- |
| `runObjectActor` | Answers `sceneActors`, and puts the other parts together |
| `createSceneSource` | Runs a React Three Fiber scene in this worker and sends the result to the renderer |
| `WorldSpace` | Everything inside is placed in VRChat's world, in metres |
| `SharedObject` | Connects a `GrabBox` to the delegate, and decides what shrinking away means between people |
| `GrabBox` | The same box every PetPlay window is in |
| delegate / replica | The pose. The owner has the real one, a copy has a replica |

Written out, without error handling, moving it to you, and keeping it in place when GPS comes and
goes, `runObjectActor` is this:

```tsx
import type { ActorId } from "@petplay/submodules/stageforge/mod.ts";
import { actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { createSceneSource, WorldSpace } from "@petplay/classes/sceneActors/sceneSource.tsx";
import { SharedObject } from "@petplay/classes/sceneActors/sharedObject.tsx";
import type { StartObject } from "@petplay/classes/sceneActors/protocol.ts";
import {
  connectDisplayDelegate,
  createOwnedDisplayDelegate,
  type DisplayDelegate,
  type DisplayPose,
} from "@petplay/classes/sharedScene/displayDelegate.ts";

const scene = createSceneSource();
let started: StartObject | null = null;
let delegate: DisplayDelegate | null = null;

async function start(payload: StartObject, pose: DisplayPose) {
  started = payload;
  await scene.start(payload.webxr, payload.sourceId);

  // The only difference between your cube and a friend's.
  delegate = payload.owner
    ? await connectDisplayDelegate(payload.owner as ActorId)
    : createOwnedDisplayDelegate("cube", pose, { canGrab: () => true });
  await delegate.ready;

  // The scene sleeps, so a new pose has to wake it. 30 frames cover the smooth playback.
  delegate.subscribe(() => scene.wake(30));

  await scene.render(
    <WorldSpace>
      <SharedObject delegate={delegate} size={[0.2, 0.2, 0.2]}>
        <mesh>
          <boxGeometry args={[0.2, 0.2, 0.2]} />
          <meshStandardMaterial color="hotpink" />
        </mesh>
      </SharedObject>
    </WorldSpace>,
  );
  return { delegate: delegate.actorId }; // What sceneActors tells other people.
}

const HERE: DisplayPose = { position: [0, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] };

new PostMan(actorState({ name: "cube" }), {
  ...scene.handlers,
  START: (payload: StartObject) => start(payload, HERE),
  // A copy: the owner reloaded, so its delegate is another one now.
  SETOWNER: async ({ owner, reconnect }: { owner: string; reconnect: boolean }) => {
    started!.owner = owner;
    if (reconnect) await start(started!, HERE);
    return true;
  },
  STATUS: () => ({ delegate: delegate?.actorId ?? null }),
  // Kept over a hot reload.
  __SNAPSHOT__: () => started && { started, pose: delegate!.snapshot().pose },
  __RESTORE__: async (kept: { started: StartObject; pose: DisplayPose } | null) => {
    if (kept) await start(kept.started, kept.pose);
    return true;
  },
  __SHUTDOWN__: () => scene.stop(),
});
```

## From the tile to your friend's room

### 1. You press the tile

```mermaid
sequenceDiagram
  participant M as cube's mod.ts
  participant W as wrist menu
  participant S as sceneActors
  participant C as cube app
  participant X as webxr
  participant I as instanceManager
  M->>S: OFFERAPP, this folder (mod.addApp)
  M->>W: add a tile
  W->>S: TOGGLE
  S->>S: read all files, hash them
  S->>C: start a worker from them, START, owner null
  C->>X: ADDSCENESOURCE, I draw actor-cube
  X-->>C: renderer, world origin, your head
  C->>C: put it in front of you, create the delegate
  C-->>S: the delegate's address
  S->>I: PUBLISH actor:cube
```

`mod.ts` and `actor.tsx` are two programs. The mod only offers the tile. The app does not run inside
it, which is why the app survives when the mod restarts.

### 2. Your friend gets it

```mermaid
sequenceDiagram
  participant I as Their instanceManager
  participant S as Their sceneActors
  participant Y as Your sceneActors
  participant C as Their cube
  participant D as Your delegate
  I->>S: there is an actor:cube now
  S->>S: is Peer Code Patches on? If not, a notice, and stop
  S->>Y: DESCRIBEACTOR
  Y-->>S: hash, list of files, your delegate
  S->>Y: FETCHACTOR, piece by piece
  S->>S: check the hash, write the files to a temporary folder
  S->>C: start, START with owner = your delegate
  C->>D: SUBSCRIBE
  D-->>C: the pose now, and every change after
```

Your files are used as they are, but `@petplay/…` imports load from **their** PetPlay. An app that
needs something new in PetPlay does not start for a friend on an older version. You then get a notice
with their error.

### 3. Someone picks it up

```mermaid
sequenceDiagram
  participant R as Their renderer
  participant X as Their webxr
  participant C as Their cube
  participant D as Your delegate
  participant Y as Your cube
  R->>C: RAYFOCUS, the laser is on you
  R->>X: RAYFOCUS
  X->>C: RAYINPUT, where the hand is and its buttons
  Note over C: grip pressed inside the GrabBox
  C->>C: follows the hand at once
  C->>D: BEGIN_GRAB
  D-->>C: yes
  loop every frame
    C->>D: UPDATE_GRAB
    D->>Y: new pose, wake up and draw
  end
  C->>D: END_GRAB
```

You own the cube, but your friend's hand moves it. The owner is where the truth is kept, not who may
touch it. The delegate settles who was first when two people grab at once.

### 4. You save the file

```mermaid
sequenceDiagram
  participant S as Your sceneActors
  participant C as Your cube
  participant F as Their sceneActors
  participant T as Their cube
  S->>S: file changed, wait 180 ms, type check
  S->>C: __SNAPSHOT__, stop
  S->>C: start the new code, __RESTORE__
  Note over C: a new delegate at the same place
  S->>F: the list again, with the new delegate
  F->>S: DESCRIBEACTOR, FETCHACTOR
  F->>T: SETOWNER, then replaced in the same way
```

- If the new version does not start, the old one comes back and you get the error as a notice.
- Only apps inside the PetPlay folder are type-checked first.
- Every copy fetches all files again, however small the change.
- Whatever is not in `__SNAPSHOT__` starts over. With `runObjectActor` only the pose is kept.

### 5. It goes away

| What happens | You (owner) | Your friend (copy) |
| --- | --- | --- |
| You press the tile again, or shrink it away | stopped | stopped |
| Your friend shrinks it away | stays, back to its earlier size | hidden until you share it again |
| You leave, or stop trusting each other | keeps running | stopped |
| Your friend turns Peer Code Patches off | keeps running | stopped within 2 s |
| Your mod is gone for more than 6 s | stopped | stopped |
| PetPlay restarts | gone | gone |

## How it gets drawn

The app never touches the graphics card. Its worker runs React and Three.js, and sends a description
of the result (shapes, materials, places) to PetPlay's renderer, which draws it with everything else.

- **It sleeps.** Without a laser on it, a grab or `scene.wake`, no frame runs at all, and the renderer
  keeps drawing the last one. An animation has to ask for more frames for as long as it moves.
- **It stays put while asleep.** `WorldSpace` only marks its content as "in the world". The renderer
  places that with the newest GPS value on every frame, so walking around costs the app nothing.
- **It holds nothing up.** An app that hangs freezes only itself.
- **It is not isolated.** The worker has PetPlay's full permissions. That is why friends need Peer
  Code Patches on.

## What you can share today

| | Shared? |
| --- | --- |
| Position, rotation, size | yes, by `SharedObject` |
| Who holds it | yes, by the delegate |
| The app's code and files | yes, by `sceneActors` |
| React state, variables, animations, sound | **no**, each copy has its own |

There is no ready-made way to share your own state. A copy knows the address of the owner's delegate
and nothing else of the owner's app, so it cannot even send it a message of its own. The only things
that pass between copies are the pose and `delegate.pointer(…)`, a place on the object with a name of
at most 64 characters that is kept for a second.

A shared state helper belongs next to the pose in the delegate: the owner keeps it, a copy asks the
owner to change it, and someone who joins late gets it with the first answer.

## Looking at a running one

```sh
deno task actor list          # yours and copies of others', with their errors
```

Both the app and its delegate are ordinary actors, so with `--agent-repl` you can ask them directly:

```sh
curl -s localhost:3987/message -H 'content-type: application/json' \
  -d '{"target":"cube","type":"STATUS","reply":true}'
```

`STATUS` tells the pose, who holds it, whether the world position is known, and whether the scene is
asleep.
