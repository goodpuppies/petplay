# Shared state

Shared state is a part of Stageforge: one actor owns some state, others have a copy that follows it.
PetPlay's [apps](scene-actors.md) use it to be the same for everyone, also for where an object is and who
holds it. It is new and marked experimental, so names may still change.

- [Working with it](#working-with-it): what an app developer writes and can count on
- [In Stageforge](#in-stageforge): the same thing between any two actors
- [How it works](#how-it-works): messages, reliability, reloads
- [In PetPlay](#in-petplay): what is added for apps and friends
- [Bringing your own sync](#bringing-your-own-sync): Cheetah and others
- [Tests](#tests) and [what is not there yet](#not-there-yet)

## The idea

**One actor, the owner, has the real state. The others have a copy, and ask the owner to change it.**

For a shared app, the owner is the app of whoever started it:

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

Stageforge's messages do not promise to arrive, and that stays so: it is up to whoever needs it. Shared
state is an optional layer on top for those who do, as `messages(transport)` is on top of a `Transport`.
It confirms and resends, so that actors which use it do not have to.

| Stageforge | PetPlay |
| --- | --- |
| Owner and copies, versions, confirming, resending | Which friends run a copy, and trust |
| `set`, actions, events, `allow` | Telling a copy who its owner is, and people's names |
| Who has a copy, the shared clock | `use()` for React, and waking the scene |
| Keeping it all over a hot reload | `runObjectActor`, `pressable` |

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
same code runs for you and for your friends. `pressable` makes
a mesh react to the laser and the trigger, but not while you hold the object, when the trigger resizes it.

### What you get

```ts
shared.use();                 // in a component: the state, drawn again when it changes
shared.get();                 // anywhere else
shared.set({ color: "gold" }); // change some fields; the others stay
shared.do.addPoint();         // run one of your actions
shared.send.pet({ at });      // tell everyone something happened
shared.live({ x });           // show something that moves every frame
await shared.hold("x");       // have a field to yourself, if nobody else has it
shared.release({ x });        // let go of it
shared.useHolder("x");        // who has it (`shared.holder("x")` elsewhere)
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
| Show something that moves while someone moves it | `live` | a slider, a chess piece in a hand |
| Keep others off something for a while | `hold` | the same, while the hand is still |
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

### Things that move with a hand

`live` is `set` for every frame. It is sent once and may get lost, since a newer one follows. Once you stop
calling it, for a third of a second, the last value becomes a normal change by itself. To have that at
once, end with a `set` or an action. Whoever moves a field has it to themselves until then:

```tsx
onPointerMove={(event) => shared.live({ x: event.point.x })}
onPointerUp={(event) => shared.set({ x: event.point.x })}
```

You do not need this for the object itself. For *other* things people can carry on their own, such as chess
pieces, use a `SharedPlace` each (`classes/sceneActors/sharedPlace.ts`): that is how the object does it.

### One person at a time

Two people on one slider would pull it to and fro. So `live` gives a field to whoever moves it first, and
`hold` keeps it for as long as you like, for example while the trigger is down:

```tsx
onPointerDown={async (event) => {
  const got = await shared.hold("volume");
  if (!got.ok) showLocked(event, got.holder?.name); // 🔒 floats up, with who has it.
}}
onPointerMove={(event) => {
  if (shared.holder("volume")?.me) shared.live({ volume: volumeAt(event) });
}}
onPointerUp={() => shared.release("volume")}
```

- `hold` takes all the fields you name, or none. If two people try at once, one gets them and the other
  hears who.
- While a field is held, whatever anyone else does to it is refused, the owner included. An action that
  touches it is refused as a whole.
- `set`, `live` and actions return `false` when they are refused here already, so for a button this is
  enough: `if (!shared.set({ on: !on })) showLocked(event, shared.holder("on")?.name)`.
- `release("volume")` leaves the last value, `release({ volume: 0.7 })` sets a final one.
- Someone who leaves, crashes or saves the file lets go by that.
- A lock is on a field, not on a part of one. Give things that people move separately a field each.

`showLocked` (`classes/sceneActors/lockedMark.tsx`) shows at most one lock every 0.7 s, so it does no harm
to call it on every move. Trying to pick up an app's object while someone has it does all this by itself.

### Who may change it

Everyone it is shared with, unless you say otherwise. The owner checks it, so a changed copy cannot
get around it. Besides `keys`, `allow` gets the `change`, the `action` it comes from, the `state`
before it, and `hold`, which is true when they want to hold those fields:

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
- **A ball in play.** `set` goes out at most 20 times a second and `live` every frame, but one person
  moves a thing at a time and nothing is predicted. See [bringing your own sync](#bringing-your-own-sync).
- **Remembering.** It is gone when the owner stops the app or leaves, like the object itself.
- **Secrets.** Everyone who has the app gets the whole state.

### Changing the state while people use it

The state is kept over a save by field name. A new field starts with the value in the new code, and a
field you removed is dropped. If you change what a field *means*, give it a new name: the kept value
is still the old kind.

For a second or so after a save, a friend can still run the previous version.

### Without `runObjectActor`

Put it in the actor's state, and say in `START` who owns it. This is all that `runObjectActor` does with it:

```tsx
new PostMan(actorState({ name: "plush", shared }), {
  ...scene.handlers,
  START: async (payload: StartObject) => {
    shared.start({ owner: payload.owner as ActorId | null, name: localParticipantName() });
    await start(payload);
  },
});
```

`payload.owner` is the address of the owner's app, or null when this is it. An app whose copies follow
another of its actors returns that one from `START` and `STATUS`, as `{ delegate }`.

### Moving an app over

Before shared state an app could only squeeze its own sync into the 64 characters of a pointer's name. Each kind
of thing has a plain place here:

| Now | Then |
| --- | --- |
| A counter in the name; higher than before means it happened again | an event |
| When a song began, sent again several times a second | `startedAt` in the state, with `shared.now()` |
| Volume | stays each person's own |

## In Stageforge

Apps import `sharedState` from PetPlay, which is Stageforge's with React added. Any other actors can use
Stageforge's own, on one machine or on several:

```ts
import { actorState, PostMan, sharedState } from "@goodpuppies/stageforge";

const shared = sharedState({ volume: 0.5, muted: false });
shared.subscribe(({ volume, muted }) => speaker.level = muted ? 0 : volume);

new PostMan(actorState({ name: "mixer", shared }), {
  START: ({ owner }: { owner: ActorId | null }) => shared.start({ owner }), // null: this one owns it.
});
```

`PostMan` finds `shared` in the actor's state and does the rest:

- It handles the messages of shared state (`SHARED`). They do not show up among the actor's own.
- It keeps the state over a hot reload, and starts it again with the same owner. The actor's own
  `__SNAPSHOT__` and `__RESTORE__` are only for its other state.
- It says goodbye when the actor stops.
- An actor can have several, told apart by the name of their field. They know nothing of each other, so
  a change of one can arrive before an earlier change of another.

`start` stays a call of your own, because only the actor knows who its owner is and when. An actor with
`shared` but no `__SNAPSHOT__` still counts as one that cannot be hot reloaded in place, because its other
state would be lost without a word.

`get`, `set`, `live`, `hold`, actions, events, `allow`, `now` and `people` are all here, and work as described above.
Finding the owner is not: an actor is told its address, or meets it in a topic, as for any message.

PetPlay does this by hand between its own actors in places. `webxr`, for example, sends every app its
whole `SceneHost` on each change. Those could use this one day.

## How it works

All of this is Stageforge's (`src/lib/SharedState.ts`).

### Who talks to whom

Copies talk only to the owner, never to each other. An actor keeps its address over a hot reload
(`PostMan.replace`), so a copy still finds its owner after one.

### The messages

All are of type `SHARED`, with the field's name as `key` and a `kind`:

| Kind | From | Says |
| --- | --- | --- |
| `have` | copy | "I am here, called this, and have version 7." On joining, after each new version, after a reload, and every 3 s |
| `do` | copy | "My changes 12 and 13", again and again until they are confirmed |
| `state` | owner | "Version 8 is this, these people are here, and I have handled your changes up to 13" |
| `live` | both | "It is here right now", to the owner and from there to the others, once |
| `event` | both | the same for something that happened |
| `bye` | both | "I am leaving", or "it ends" |

```mermaid
sequenceDiagram
  participant C as Friend's cube
  participant O as Your cube (owner)
  participant D as Another friend's cube
  C->>O: have, nothing yet
  O-->>C: state, version 7, everything
  Note over C: draws for the first time
  Note over C: presses the button, turns gold at once
  C-xO: do, change 1 (lost)
  C->>O: do, change 1, again
  Note over O: change 1 is new: apply it, version 8
  O-->>C: state, version 8, handled up to 1
  O-xD: state, version 8 (lost)
  O-->>D: state, version 8, again
  D->>O: have, version 8
```

### Copy to owner: every change counts

- Each copy numbers its changes. The owner handles them strictly in order and remembers the last
  number for each copy, so a change that arrives twice is only confirmed again.
- A copy resends what is not confirmed after 0.25 s, then less and less often, down to every 2 s.
- What a copy shows is the owner's last state with its own unconfirmed changes on top. That is why a
  press shows at once, and why a refused change goes away by itself.
- Several `set`s that have not been sent yet become one, so a slider does not build a queue. An action
  is sent at once.
- A refused change (`allow`, an error in an action, too large) is confirmed as refused, and logged
  for its developer.

### Owner to copies: only the newest counts

This half can be simpler than TCP. The owner always sends the **whole newest state**, never a
difference. If versions 5 and 6 are lost, 7 is enough. The owner sends again to whoever has not
confirmed the newest version. Joining, coming back after a dropout and reloading are then all the same
case: a copy that is behind.

A copy ignores anything older than what it has.

### Live values

- A live value is a part of the owner's state from when it arrives, but of no version yet. It joins the next
  version, whatever causes that, or one of its own after a second without news. So whoever missed it gets
  it in the end, also when the person who moved it has vanished.
- Live values are numbered in each direction, and one that arrives late is dropped. A change says how many
  live values came before it, so none of those can undo it.

### Holding

- Who holds what is kept by the owner and sent with the state. `hold` and `release` are changes like any
  other: numbered, confirmed, and in order with the rest.
- A copy that holds something says `have` every 0.4 s instead of every 3 s. After 1.5 s without a word the
  owner lets go for them. What is held by `live` alone ends a second after the last value.
- Whoever holds something keeps it while the *owner* reloads. A reload of their own lets go: the hand was in
  the version before.

### Hot reload

- **The owner** keeps its state, its version, and the last handled change of each copy. From
  the moment that is written down (`__SNAPSHOT__`) it handles nothing more. Otherwise a change could
  be confirmed to someone and then be lost with the old version. The copy just sends it again.
- **A copy** keeps its state, its number, and its unconfirmed changes.
- If the new version does not start, the old one continues from the same snapshot.
- If there is no snapshot to continue from, the owner starts a new *run* (a random id in every
  message). Copies then drop what they have and join again, also if their version number was higher.

### People

The owner keeps a list of who has a copy and sends it with the state. Each has an `id`, `owner`, `me`, and
the `name` it gave in `start`.

- Someone is dropped after 10 s without a word, or at once if they say goodbye. They come back by
  themselves with the next `have`.
- A name is what the copy says it is, good for showing and not as proof of who it is. `id` is the
  actor's address: a message can be sent to it, and it is another one each time an app is started.
- If a copy has not heard from the owner for 10 s, `shared.connected` is false. Its changes wait.

### The clock

Each `have` gets an answer with the owner's time in it. A copy takes half of the round trip as
the way back, and trusts the quickest of the last few answers most. Expect it to be right within a few
tens of milliseconds, which is enough to dance together and not enough to sing in phase.

### Cost

With nobody pressing anything: one small message each way for each friend every 3 s. A change costs
the size of the whole state for each friend.

### What the owner checks

Known fields only, plain JSON, the size limit, and `allow`. Who may send it a message at all is decided
before that, by Stageforge's remote policy.

## In PetPlay

`classes/sceneActors/sharedState.ts` is thin: Stageforge's `sharedState`, plus `use()` and `usePeople()`.
`runObjectActor` puts it in the actor's state, starts it, and wakes the scene when the state changes, and
only then.

### Finding the owner

`sceneActors` tells a copy the address of the owner's app in `START`. It stays the same over a hot reload,
so nothing has to reconnect after one. The name is the one PetPlay shows for whoever holds something.

### Trust

Only people who may run the copy get this far: trusted, connected directly, and with Peer Code Patches
on. But copies know the address of the owner's app, so the remote policy refuses a peer's `SETOWNER`,
`BRING` and scene messages for any actor, and an app that runs cannot be started again.

### Where the object is

There is no special channel for it. `SharedPlace` (`classes/sceneActors/sharedPlace.ts`) is one more shared
state, `{ pose }`, and carrying something comes out of the parts above:

| What happens | What it is |
| --- | --- |
| You close your hand on it | `hold("pose")` |
| Someone else has it in their hand | that says who, and a 🔒 with their name floats up |
| You carry it | `live({ pose })` |
| You let go | `release({ pose })`. It is confirmed, so everyone has it in the same place |
| You vanish while you hold it | the owner lets go for you after 1.5 s, as for any field |
| Someone else carries it | drawn a little behind and smoothed (`poseSmoothing.ts`), as for shared screens |

It is a state of its own, next to the app's, so moving the object does not send the app's state.

Shared **screens** still use `displayDelegate.ts`, which came first and works in much the same way, but also
hands out the video. Both answer to the same calls (`MovableDelegate`).

## Bringing your own sync

Shared state is a default, not a layer everything must go through. It gets no private help from
Stageforge or PetPlay, so another library can stand in the same place. An app always has:

| | From |
| --- | --- |
| Its place in the room, grabbing, resizing | `GrabBox`, `SharedObject` |
| Who is there, and who owns it | `shared.people`, or `owner` in the `START` payload |
| Messages to the others' apps | `PostMan`, to the address in `people` |
| A direct connection | Stageforge's `Transport.open(address, { purpose })` |
| Its code at everyone's, hot reload, going away with its owner | `sceneActors` |

**PurrNet Cheetah**, for games that need prediction and rollback, would use it like this:

- The owner hosts the match, and copies join it.
- Its packets go through a `Transport`. Its native library has a hook for a network supplied by the
  program around it, and handles lost and reordered packets itself.
- Shared state holds what is around the match: which game, who plays, the scores of earlier rounds.
- `GrabBox` holds the whole table. The match does not know that it can be carried around.

None of this has been tried. It needs an iroh kind of `Transport` with unreliable datagrams inside the
existing friend link, which does not exist yet.

Deliberately not in shared state: rollback, physics, continuing when the owner leaves, and merging text
that two people edit at once. An app that needs one of those uses a library for it.

## Tests

- `submodules/stageforge/test/sharedState.test.ts`: simulated time and a bad network. In 150 random runs a
  third of all messages is lost, others come twice or late, and people hold, let go and reload at any moment. In the end
  everyone has the same, and every action has counted once. `SHARED_STATE_RUNS` does more of them, and
  `SHARED_STATE_SEED` repeats one.
- `submodules/stageforge/test/sharedStateActors.test.ts`: in real actors, over a replacement.
- `classes/sceneActors/sharedPlace.test.ts`: taking, carrying and letting go, two at once, vanishing.
- `tests/actors/sceneActors.remote.test.ts`: two processes over iroh, with a latecomer and a save.
- `deno task playtest actors`: the cube, pressed and carried in the scene.

## Not there yet

- **Shared screens** have a lock and its sign of their own, older than this. They could move over.
- **Throwing and catching.** An app can do it with `live`, but there is nothing ready-made.
- **Fast values as datagrams.** `live` still shares one ordered stream with everything else to that friend,
  so a lost packet holds it up ([networking](../networking.md#weak-spots)).
- **Which version of the code each person runs.** A library that needs the same build everywhere would.
