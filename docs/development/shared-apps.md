# Shared apps, under the hood

What really happens when you run the 30 lines of [`mods/apps/cube`](../../mods/apps/cube/actor.tsx)
and a friend picks the cube up. To write and run one, start with [scene actors](scene-actors.md); for
the network below all this, see [how multiplayer works](../networking.md).

## The one thing to know

**Nobody streams the cube to anybody.** Your friend gets your source code and runs a second cube on
their computer. The two are separate programs that agree on some [shared state](shared-state.md):

```mermaid
flowchart LR
  subgraph You
    A1["cube app<br/>draws a box"] --- D["the real state<br/>place: pose, who has it<br/>shared: color"]
  end
  subgraph Friend
    A2["the same code<br/>draws its own box"] --- R["a copy of the state"]
  end
  D <==>|"changes, and who has seen them"| R
```

Everything that is not shared state is **separate for each person**:

```tsx
const shared = sharedState({ color: "hotpink" as Color }); // The same for everyone.

function Cube() {
  const { color } = shared.use();
  const [open, setOpen] = useState(false); // Yours alone.
```

## What the short version hides

The cube calls `runObjectActor({ name, size, View, shared })`. That turns the file into an actor, a program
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
    PL["SharedPlace<br/>the pose, a shared state<br/>sharedPlace.ts"]
    SH["shared<br/>your own shared state"]
  end
  ROA --> SS --> WS --> SO --> GB --> V
  SO <--> PL
  V <--> SH
  PL & SH <-->|"SHARED"| OT["the same app<br/>at your friends"]
  SA["sceneActors<br/>starts, reloads, shares"] <-->|"START, SETOWNER, STATUS"| ROA
  WX["webxr<br/>PetPlay's scene"] <-->|"controllers, world origin"| SS
  SS -->|"what to draw"| RO["renderer"]
```

| Part | What it does |
| --- | --- |
| `runObjectActor` | Answers `sceneActors`, and puts the other parts together |
| `createSceneSource` | Runs a React Three Fiber scene in this worker and sends the result to the renderer |
| `WorldSpace` | Everything inside is placed in VRChat's world, in metres |
| `SharedObject` | Connects a `GrabBox` to the place, and decides what shrinking away means between people |
| `GrabBox` | The same box every PetPlay window is in |
| `SharedPlace` | Where it is and who holds it: [a shared state like any other](shared-state.md#where-the-object-is) |
| `shared` | What the app itself shares |

Written out, without error handling, moving it to you, and keeping it in place when GPS comes and
goes, `runObjectActor` is this. `SIZE`, `shared` and `Cube` are the app's own, as in `mods/apps/cube`:

```tsx
import { type ActorId, actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { createSceneSource, WorldSpace } from "@petplay/classes/sceneActors/sceneSource.tsx";
import { LockedMarks } from "@petplay/classes/sceneActors/lockedMark.tsx";
import { SharedObject } from "@petplay/classes/sceneActors/sharedObject.tsx";
import { SharedPlace } from "@petplay/classes/sceneActors/sharedPlace.ts";
import type { StartObject } from "@petplay/classes/sceneActors/protocol.ts";
import {
  type DisplayPose,
  localParticipantName,
} from "@petplay/classes/sharedScene/displayDelegate.ts";

const HERE: DisplayPose = { position: [0, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] };
const scene = createSceneSource();
const place = new SharedPlace();
let started: StartObject | null = null;

// The scene sleeps, so a change has to wake it. 30 frames cover the smooth playback of a motion.
place.subscribe(() => scene.wake(30));
shared.subscribe(() => scene.wake(4));

async function start(payload: StartObject) {
  started = payload;
  await scene.start(payload.webxr, payload.sourceId);

  // The only difference between your cube and a friend's: yours has no owner but itself.
  const owner = payload.owner as ActorId | null;
  const name = localParticipantName();
  place.start({ owner, name, pose: () => HERE });
  shared.start({ owner, name });

  // A copy waits for the owner's state.
  await Promise.all([place.ready, shared.whenReady()]);
  await scene.render(
    <WorldSpace>
      <SharedObject delegate={place} size={SIZE}>
        <Cube />
      </SharedObject>
      <LockedMarks />
    </WorldSpace>,
  );
}

// Stageforge finds the shared states here, and keeps them over a hot reload.
new PostMan(actorState({ name: "cube", place: place.state, shared }), {
  ...scene.handlers,
  START: start,
  SETOWNER: () => true,
  STATUS: () => ({ pose: place.snapshot().pose }),
  __SNAPSHOT__: () => started,
  __RESTORE__: async (kept: StartObject | null) => {
    if (kept) await start(kept);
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
  C->>C: put it in front of you, own its state
  C-->>S: started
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
  participant D as Your cube
  I->>S: there is an actor:cube now
  S->>S: is Peer Code Patches on? If not, a notice, and stop
  S->>Y: DESCRIBEACTOR
  Y-->>S: hash, list of files, your cube's address
  S->>Y: FETCHACTOR, piece by piece
  S->>S: check the hash, write the files to a temporary folder
  S->>C: start, START with owner = your cube
  C->>D: SHARED have, nothing yet
  D-->>C: SHARED state, all of it, and again on every change
  C->>C: draw it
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
  participant Y as Your cube
  R->>C: RAYFOCUS, the laser is on you
  R->>X: RAYFOCUS
  X->>C: RAYINPUT, where the hand is and its buttons
  Note over C: grip pressed inside the GrabBox
  C->>C: follows the hand at once
  C->>Y: SHARED do, hold the pose
  Y-->>C: SHARED state, you have it
  loop every frame
    C->>Y: SHARED live, the pose
    Note over Y: wake up and draw,<br/>and pass it on to the others
  end
  C->>Y: SHARED do, release it here
  Y-->>C: SHARED state, nobody has it
```

You own the cube, but your friend's hand moves it. The owner is where the truth is kept, not who may
touch it. Your cube settles who was first when two people grab at once, and whoever reaches for it while
someone has it gets a 🔒 with their name.

A press on the cube is shorter: `shared.set({ color })` shows at once on their side, goes to yours as
`SHARED do`, and comes back to everyone as `SHARED state`.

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
  Note over C: same address, same state
  S->>F: the list again
  F->>S: DESCRIBEACTOR, FETCHACTOR
  F->>T: replaced in the same way
```

- If the new version does not start, the old one comes back and you get the error as a notice.
- Only apps inside the PetPlay folder are type-checked first.
- Every copy fetches all files again, however small the change.
- Shared state is kept, and changes made meanwhile are sent again. With `runObjectActor` everything else
  starts over, such as `useState`.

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

## What is shared

| | Shared? |
| --- | --- |
| Position, rotation, size, and who holds it | yes, by `SharedPlace` |
| What you put in `sharedState` | yes: [how to use it](shared-state.md) |
| The app's code and files | yes, by `sceneActors` |
| React state, variables, animations, sound | **no**, each copy has its own |

## Looking at a running one

```sh
deno task actor list          # yours and copies of others', with their errors
```

The app is an ordinary actor, so with `--agent-repl` you can ask it directly:

```sh
curl -s localhost:3987/message -H 'content-type: application/json' \
  -d '{"target":"cube","type":"STATUS","reply":true}'
```

`STATUS` tells the pose, who holds it, the shared state, who has the app open, whether the world position
is known, and whether the scene is asleep.
