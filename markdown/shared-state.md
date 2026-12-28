# Shared state for apps

Status: design, 2026-12-28. Nothing here is built yet. Names may still change.

Today friends who share an [app](../docs/development/shared-apps.md) share its pose and nothing else: press a
button on your cube, and your friend's cube does not change. This plan adds the rest, as a small module
that apps use, and leaves room for libraries such as PurrNet Cheetah to do it their own way.

- [Working with it](#working-with-it): what an app developer writes and can count on
- [How it works](#how-it-works): messages, reliability, reloads
- [Bringing your own sync](#bringing-your-own-sync): Cheetah and others
- [Building it](#building-it): steps, tests, open questions

## The idea

**The owner's app has the real state. Everyone else's has a copy, and asks the owner to change it.**

```mermaid
flowchart LR
  subgraph You["You (owner)"]
    A["cube app<br/>the real state"]
  end
  subgraph F1["Friend"]
    B["their cube<br/>a copy"]
  end
  subgraph F2["Another friend"]
    C["their cube<br/>a copy"]
  end
  B -->|"please change this"| A
  A -->|"this is the state now"| B
  A -->|"this is the state now"| C
```

It is made of ordinary Stageforge messages. Stageforge does not promise that a message arrives, and
should not: that is up to whoever needs it. So confirming and resending is this module's job.

## Working with it

### The smallest one

A cube whose colour everyone sees, and anyone can change:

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

It is `useState`, except that everyone has the same one. There is no "am I the owner" anywhere: the
same code runs for you and for your friends. (`pressable` is new too: today a mesh needs three
untyped properties before the trigger reaches it.)

### What you get

```ts
shared.use();                 // in a component: the state, drawn again when it changes
shared.get();                 // anywhere else
shared.set({ color: "gold" }); // change some fields; the others stay
shared.do.addPoint();         // run one of your actions
shared.send.pet({ at });      // tell everyone something happened
shared.usePeople();           // who has it open, and who owns it (`shared.people` elsewhere)
shared.now();                 // a clock everyone agrees on
```

All of it is typed from what you pass to `sharedState`. A wrong field name or value is a type error.

Share the value itself (`"gold"`), not its place in a list: a number allows colours that do not exist,
and means another colour to everyone once you reorder the list.

### Which one do I need?

| I want to | Use | Example |
| --- | --- | --- |
| Set something to a value | `set` | colour, song on, lamp off |
| Change something based on what it was | an action | add a point, add a name to a list |
| Show something that happens and is over | an event | petted, a squeak, confetti |
| Keep something for each person | `useState` | volume, an open menu |
| Move, turn or resize the whole thing | nothing, `GrabBox` does it | |

A good test for the first three: **should someone who joins a minute later see it?** If so it is
state. If not it is an event.

### Actions: when the old value matters

If two people press "add a point" at once and both `set({ points: 4 })`, one point is gone. An action
tells the owner what to do instead of what the result is:

```tsx
const shared = sharedState({ points: 0 }, {
  actions: {
    addPoint: (state) => ({ points: state.points + 1 }),
    addPoints: (state, count: number) => ({ points: state.points + count }),
  },
});

shared.do.addPoint();
shared.do.addPoints(3);
```

An action gets the state, what you passed, and who asked, and returns the fields to change. It runs
on your side at once and again at the owner, so it must only use what it is given. Pick a random
number before you call it, not inside it.

### Events: things that happen

```tsx
const shared = sharedState({}, {
  events: {
    pet({ at }: { at: Vec3 }, who) {
      squish(at, who.name); // Runs for everyone, also for who sent it.
    },
  },
});

shared.send.pet({ at });
```

An event is sent once and **can get lost**. Nobody who joins later gets it.

### Things that move with time

Do not share every step of an animation. Share when it began, and let everyone work out the rest:

```tsx
const shared = sharedState({ song: null as { startedAt: number } | null });

shared.set({ song: { startedAt: shared.now() + 900 } }); // Begins in 0.9 s, for everyone.

const { song } = shared.get();
const position = song && shared.now() - song.startedAt;  // The same everywhere, also if you join late.
```

`shared.now()` is the owner's clock, in milliseconds. Computers' clocks can be seconds apart, so
`Date.now()` does not work for this.

### Who may change it

Everyone it is shared with, unless you say otherwise. The owner checks it, so a changed copy cannot
get around it:

```tsx
const shared = sharedState({ points: 0, locked: false }, {
  allow: ({ keys }, who) => who.owner || !keys.includes("locked"),
});
```

### What you can count on

- **Your own change shows at once.** You do not wait for the owner to see your button react.
- **Everyone ends up with the same state**, however bad the connection was in between.
- **An action counts once**, never twice, also when it had to be sent again.
- **Your changes are applied in the order you made them.**
- **Someone who joins late has the whole state** before your `View` is drawn for them.
- **Saving the file keeps the state**, for you and for everyone.
- **In between, people can differ for a moment.** If two people set the same field at once, the one
  the owner hears last wins, and the other sees their value change.
- **You may not see every step.** After a hiccup, a copy goes straight to the newest state. Do not use
  "the state changed" as an event.

### What it is not for

- **Large things.** The whole state can be at most 64 KB as JSON. Models, sounds and pictures belong in
  the app's folder, which is shared already.
- **Fast things.** Changes are sent at most 20 times a second. Dragging a slider is fine; a ball in
  play is not.
- **Remembering.** It is gone when the owner stops the app or leaves, like the object itself.
- **Secrets.** Everyone who has the app gets the whole state.

### Changing the state while people use it

The state is kept over a save by field name. A new field starts with the value in the new code, and a
field you removed is dropped. If you change what a field *means*, give it a new name: the kept value
is still the old kind.

For a second or so after a save, a friend can still run the previous version.

### Without `runObjectActor`

Like `createSceneSource`, it is a part to put into your own actor:

```tsx
new PostMan(actorState({ name: "fumo" }), {
  ...scene.handlers,
  ...shared.handlers,
  START: async (payload: StartObject) => {
    shared.start(payload); // Owner or copy: it is in the payload.
    return await start(payload);
  },
  __SNAPSHOT__: () => ({ shared: shared.snapshot() /* … */ }),
  __RESTORE__: (kept) => shared.restore(kept.shared),
  __SHUTDOWN__: () => shared.stop(),
});
```

### What it changes for the fumo

The fumo has a sync of its own already, squeezed into the 64 characters of a pointer's name. Each
piece has a plain place here:

| Now | Then |
| --- | --- |
| A touch counter in the name; higher than before means petted | `events.pet` |
| Song number and elapsed time in the name, sent again every 0.4 s | `state.song.startedAt` |
| Volume | stays `useState`-like, for each person |
| Throwing and catching | stays on the pose; see [open questions](#open-questions) |

## How it works

### Who talks to whom

Copies talk only to the owner's app. So `sceneActors` tells a copy the address of the owner's **app**,
next to that of its delegate, which it gets now. The app keeps its address over a hot reload
(`PostMan.replace`), the delegate does not.

### Three messages

| Message | From | Says |
| --- | --- | --- |
| `SHAREDHAVE` | copy | "I am here, called this, and have version 7." On joining, after each new version, after a reload, and every 3 s |
| `SHAREDDO` | copy | "My changes 12 and 13", again and again until they are confirmed |
| `SHAREDSTATE` | owner | "Version 8 is this, these people are here, and I have handled your changes up to 13" |

Events are a fourth, `SHAREDEVENT`: once to the owner, who passes it on once to everyone else.

```mermaid
sequenceDiagram
  participant C as Friend's cube
  participant O as Your cube (owner)
  participant D as Another friend's cube
  C->>O: SHAREDHAVE, nothing yet
  O-->>C: SHAREDSTATE version 7, everything
  Note over C: draws for the first time
  Note over C: presses the button, turns gold at once
  C-xO: SHAREDDO change 1 (lost)
  C->>O: SHAREDDO change 1, again
  Note over O: change 1 is new: apply it, version 8
  O-->>C: SHAREDSTATE version 8, handled up to 1
  O-xD: SHAREDSTATE version 8 (lost)
  O-->>D: SHAREDSTATE version 8, again
  D->>O: SHAREDHAVE version 8
```

### Copy to owner: every change counts

- Each copy numbers its changes. The owner handles them strictly in order and remembers the last
  number for each copy, so a change that arrives twice is only confirmed again.
- A copy resends what is not confirmed after 0.25 s, then less and less often, down to every 2 s.
- What a copy shows is the owner's last state with its own unconfirmed changes on top. That is why a
  press shows at once, and why a refused change goes away by itself.
- Several `set`s that have not been sent yet become one, so a slider does not build a queue.
- A refused change (`allow`, an error in an action, too large) is confirmed as refused, and logged
  for its developer.

### Owner to copies: only the newest counts

This half can be simpler than TCP. The owner always sends the **whole newest state**, never a
difference. If versions 5 and 6 are lost, 7 is enough. The owner sends again to whoever has not
confirmed the newest version. Joining, coming back after a dropout and reloading are then all the same
case: a copy that is behind.

A copy ignores anything older than what it has.

### Hot reload

- **The owner's app** keeps its state, its version, and the last handled change of each copy. From
  the moment that is written down (`__SNAPSHOT__`) it handles nothing more. Otherwise a change could
  be confirmed to someone and then be lost with the old version. The copy just sends it again.
- **A copy** keeps its state, its number, and its unconfirmed changes.
- If the new version does not start, the old one continues from the same snapshot.
- If there is no snapshot to continue from, the owner starts a new *run* (a random id in every
  message). Copies then drop what they have and join again, also if their version number was higher.

### People

The owner keeps the list and sends it with the state. A person has an `id`, a `name`, `owner`, `me`,
the address of their app, and the version of the code they run.

- Someone is dropped after 10 s without `SHAREDHAVE`, or at once if they say goodbye or their
  connection closes. They come back by themselves with the next one.
- The name is what their PetPlay says it is, good for showing and not as proof of who it is. `id` is
  the address of their app, which they cannot choose, but it is another one each time they join.
- If a copy has not heard from the owner for 10 s, `shared.connected` is false. Its changes wait.

### The clock

Each `SHAREDHAVE` gets an answer with the owner's time in it. A copy takes half of the round trip as
the way back, and trusts the quickest of the last few answers most. Expect it to be right within a few
tens of milliseconds, which is enough to dance together and not enough to sing in phase.

### Cost

With nobody pressing anything: one small message each way for each friend every 3 s. A change costs
the size of the whole state for each friend. Nothing wakes the scene unless the state changed.

### Trust

Only people who may run the copy get this far: trusted, connected directly, and with Peer Code Patches
on. Still:

- Copies now know the app's own address, so the remote policy must refuse a peer's `START`,
  `SETOWNER`, `BRING` and scene messages for any app. Today it goes by the names of PetPlay's own
  actors and does not cover apps.
- The owner checks what arrives: known fields only, plain JSON, the size limit, and `allow`.

### The pose stays where it is, for now

A pose is state too: it has one owner, versions, and people who ask to change it. But it also needs a
holder, 90 updates a second, smoothing, and no resending while it moves, and shared screens use the
same code. So the first version leaves `displayDelegate` alone.

It has the gap this plan closes, though: the last message after letting go is sent once, and if it is
lost, someone sees the object a little off until it moves again. The last step makes that resting pose
part of the confirmed state.

## Bringing your own sync

Shared state is a default, not a layer everything must go through. It gets no private help from
PetPlay, so another library can stand in the same place. An app always has:

| | From |
| --- | --- |
| Its place in the room, grabbing, resizing | `GrabBox`, `SharedObject` |
| Who is there, who owns it, which version they run | `shared.people`, or the same `START` payload |
| Messages to the others' apps | `PostMan`, to the address in `people` |
| A direct connection | Stageforge's `Transport.open(address, { purpose })` |
| Its code at everyone's, hot reload, going away with its owner | `sceneActors` |

**PurrNet Cheetah**, for games that need prediction and rollback, would use it like this:

- The owner hosts the match, and copies join it.
- Its packets go through a `Transport`. Its native library has a hook for a network supplied by the
  program around it, and handles lost and reordered packets itself.
- Shared state holds what is around the match: which game, who plays, the scores of earlier rounds.
- `GrabBox` holds the whole table. The match does not know that it can be carried around.

It needs an iroh kind of `Transport` with unreliable datagrams, inside the existing friend link. There
is none yet, and shared state does not need it. None of this has been tried.

Deliberately not in shared state: rollback, physics, continuing when the owner leaves, and merging text
that two people edit at once. An app that needs one of those uses a library for it.

## Building it

1. **The module**, `classes/sceneActors/sharedState.ts`, with its test. The core knows only "send" and
   "received", so that a test can lose, repeat and reorder messages without a network.
2. **Joining:** the owner's app address and code version in `START` and `SETOWNER`, `people`, the
   `shared` option of `runObjectActor`, and the remote policy.
3. **The cube** gets its colour, with `pressable`. The docs (`shared-apps.md`, `scene-actors.md`)
   change with it.
4. **The fumo** moves its petting and song over. Its label in the pointer's name goes.
5. **The resting pose** is confirmed. Last, because shared screens depend on that code.

PetPlay stays usable after each step. Friends need a PetPlay that has it: an app that uses shared state
does not start on an older one, and the owner gets a notice, as for anything new today.

### Tests

- **Bad network, simulated:** an owner and three copies, random changes, a third of all messages lost,
  some twice, some late. In the end everyone has the same state and every action counted once. Many
  random runs, each repeatable from its number.
- **Reloads in the same test:** owner and copies restart at random moments, also right after a change.
- **For real:** the two-process iroh test gets a latecomer, a change from each side, and a save.
- **In the headset:** the cube, with a friend.

### Open questions

Each with what I would do unless you disagree.

1. **Where it lives.** In PetPlay, but importing nothing of PetPlay's in its core, so it can become a
   part of Stageforge once a second project wants it.
2. **The whole state each time, or only what changed?** The whole. It is what makes recovery simple, and
   64 KB is far more than these apps need.
3. **Do changes show at once, or when the owner agrees?** At once. A button that waits for the network
   feels broken in VR. The price is that a refused change is visible for a moment.
4. **Throwing and catching** in the fumo. Leave it on the pose until step 5 is done, then see whether
   other apps want it. If so it belongs in `SharedObject`, not in the fumo.
5. **One state for each app.** Yes. Two of them would need names, and nobody has asked.
