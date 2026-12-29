# How multiplayer works

What happens between two PetPlays in the same VRChat instance: how they find each other, what runs
between them, and who decides what. As of 2026-12-28. How trust is proven, and what a stranger can
and cannot see, is in [VRChat peer discovery](security/vrchat-discovery.md).

## In short

- **There is no game server.** Two PetPlays talk straight to each other. A small public server only
  helps them meet, and cannot read what they tell it.
- **VRChat is not involved either.** PetPlay reads who is in the instance from VRChat's log on your
  own computer, and where you stand from your avatar's GPS over local OSC.
- **Nothing happens without trust.** Until both have pressed Trust there is only a handshake, through
  a relay that hides IP addresses.
- **Everything shared has one owner,** the PetPlay that brought it. The owner keeps the real
  position; everyone else has a copy that follows it.
- **Three kinds of traffic:** small messages (positions, grabs, clicks), app source code, and video
  and sound. The first two use one connection, video and sound have their own.

## The whole picture

```mermaid
flowchart LR
  subgraph A["Your computer"]
    VA["VRChat"]
    subgraph PA["PetPlay"]
      PRA["vrchatPresence<br/>reads VRChat's log"]
      PEA["peers<br/>handshake, trust"]
      IMA["instanceManager<br/>list of shared things"]
      OBA["shared screens and apps"]
      LA["petplay-media link<br/>iroh"]
      MA["petplay-media<br/>video and sound"]
    end
  end
  subgraph NET["Internet"]
    T[("topic.petplay.fi<br/>meeting point")]
    R[("iroh relay")]
  end
  subgraph B["A friend's computer"]
    LB["petplay-media link"]
    MB["petplay-media"]
    PB["the same parts"]
  end
  VA -->|log file| PRA
  VA -->|"avatar GPS, OSC"| OBA
  PRA --> PEA --> IMA --> OBA
  PEA --> LA
  OBA --> LA
  OBA --> MA
  PEA -.->|"sealed: I am here"| T
  T -.-> PB
  LA -.->|before trust| R -.-> LB
  LA <==>|"after trust: messages, app code"| LB
  MA ==>|"video, sound"| MB
  LB --- PB
  MB --- PB
```

Dotted lines carry only what is needed to meet. Thick lines go straight between the two computers
when their routers allow it. If not, the relay passes the encrypted traffic on, which works but adds
delay. The instance menu shows which it is, with the round trip time.

With more people it is a mesh: every pair that trusts each other has its own link.

```mermaid
flowchart LR
  A((A)) <==> B((B))
  B <==> C((C))
  A <==> C
  A <-. "no trust: handshake only" .-> D((D))
```

## Joining: from entering a world to seeing things

```mermaid
sequenceDiagram
  autonumber
  participant A as Your PetPlay
  participant T as topic.petplay.fi
  participant B as Friend's PetPlay
  Note over A,B: 1. Meet
  A->>A: VRChat's log names the instance and who is in it (read every second)
  A->>T: join a topic named after a hash of the instance, with a sealed address
  T->>B: passes it on, unable to read it
  B->>A: connects through the relay, no IP addresses
  Note over A,B: 2. Handshake
  A->>B: CHALLENGE, with proof of knowing the instance
  B-->>A: name, public key, signature
  B->>A: CHALLENGE the other way
  A-->>B: name, public key, signature
  Note over A,B: 3. Trust: a prompt the first time, remembered after that
  A->>B: DIRECTOFFER, the address of the direct endpoint
  B->>A: DIRECTOFFER, you are allowed in
  A->>B: direct connection, its encryption checked against the known key
  Note over A,B: 4. Share
  A->>B: SYNC, what do you share here?
  B-->>A: DIRECTORY, a list of things and who owns each
  A->>B: SUBSCRIBE to each one's owner
  B-->>A: where it is now, then every change
```

The topic server keeps nothing. Someone who arrives later is noticed by those already there, who
connect to them; everyone also announces themselves again every 15 seconds. The server matters only
for meeting: links that exist do not run through it.

A direct link that fails is tried again every 5 seconds. Leaving the instance, untrusting or
disconnecting someone closes it and removes what they shared.

## The links

A PetPlay runs one helper process, `petplay-media link`, with two iroh endpoints:

| | Discovery | Direct |
| --- | --- | --- |
| For | anyone in the topic | people you trust |
| Route | relay only | straight between computers, relay as a fallback |
| Your IP address | not shown to others | known to that friend |
| May ask for | the handshake, and requests that carry a token | what `remotePolicy.ts` lists |
| Known through | the sealed record on the topic server | `DIRECTOFFER`, after trust |

```mermaid
flowchart LR
  M["actor message<br/>to: displayDelegate@…"] --> H["Stageforge hub<br/>who has that actor?"]
  H -->|here| W["worker"]
  H -->|elsewhere| J["JSON"] --> F["length + text frame<br/>16 MB at most"] --> Q["QUIC stream<br/>encrypted, reliable, in order"]
  Q --> P{"remotePolicy.ts<br/>allowed from them?"}
  P -->|yes| W2["their worker"]
  P -->|no| X["refused with an error"]
```

Code in PetPlay does not deal with any of this. An actor on another computer is addressed like one
in the next worker, with the same `PostMan.PostMessage`. The hub learns a route when an actor is
introduced (`ADDCONTACT`) or when a message arrives from it.

People you trust may only send what PetPlays send each other, which `remotePolicy.ts` lists by actor.
Anything else is refused, as is an answer to something that was not asked. With **Run Friends' Code**
on, which is only for the instance it was turned on in, they may message any actor and run code
(`EVALJS`, shared apps, peer patches). Changing who you trust or what you share, starting or stopping
your apps and shutting things down is refused even then.

## Shared things

### Who has what

The `instanceManager` only keeps the list. Each entry is an id, a kind (`display` for a screen,
`actor` for an app) and the address of the thing's owner, its **delegate**. Positions never go
through the manager.

```mermaid
flowchart TB
  subgraph O["The owner's PetPlay"]
    D["displayDelegate<br/>the real position, who holds it"]
  end
  subgraph V1["Viewer 1"]
    R1["displayReplica"]
  end
  subgraph V2["Viewer 2"]
    R2["displayReplica"]
  end
  R1 -->|"grab, move, let go"| D
  D -->|state| R1
  D -->|state| R2
  R2 -->|"grab, move, let go"| D
```

Viewers never talk to each other about a thing. When viewer 1 moves it, viewer 2 hears that from the
owner.

### Picking something up

```mermaid
sequenceDiagram
  participant H as Holder (viewer 1)
  participant O as Owner
  participant V as Viewer 2
  H->>H: moves with the hand at once
  H->>O: BEGIN_GRAB
  alt free
    O-->>H: yes, with a token
    O->>V: held by viewer 1
    loop every frame while held
      H->>O: UPDATE_GRAB, position and number
      O->>V: DISPLAY_STATE
      V->>V: plays it back a moment later, smoothly
    end
    H->>O: END_GRAB
    O->>V: free again
  else someone else has it
    O-->>H: no, and it goes back
  end
```

- **You never wait for the network.** What you hold follows your hand immediately. The answer only
  matters if someone else was faster.
- **A hold is a lease.** The holder renews it every 0.4 s. After 1.5 s of silence the owner lets go
  for them, so a crash cannot lock anything.
- **Others see it slightly late, on purpose.** Updates arrive unevenly, so a copy plays them back 30
  to 200 ms behind and fills in between. The delay adapts: 1.5 × the usual gap between updates + 3 ×
  how much that varies.

```mermaid
flowchart LR
  A["your hand"] -->|"one way to the owner"| B["owner"] -->|"one way to the viewer"| C["viewer"] -->|"playback, 30 to 200 ms"| D["what they see"]
```

If the owner is the one holding it, or the one watching, one of those trips is not there.

### Why it is in the same place for everyone

Only **world** positions are sent: metres in VRChat's world. Each PetPlay converts them for its own
room with its own avatar GPS.

```mermaid
flowchart LR
  subgraph You
    R1["position in your room"] -->|your GPS| W["position in the world"]
  end
  W ==>|sent| W2
  subgraph Friend
    W2["position in the world"] -->|their GPS| R2["position in their room"]
  end
```

Your GPS never leaves your computer. An error in someone's GPS therefore moves everything for that
person only. Without GPS there is nowhere to put a friend's thing, so it is hidden. Moving through
the world sends nothing; only moving the thing does.

## Shared apps

An app (`mods/apps/`, [scene actors](development/scene-actors.md)) is not streamed. Each person runs
their own copy of it from your source, and the copies follow the owner's
[shared state](development/shared-state.md). The whole story is in
[shared apps, under the hood](development/shared-apps.md).

```mermaid
sequenceDiagram
  participant A as Your sceneActors
  participant B as Friend's sceneActors
  participant C as Their copy
  A->>B: in the list: actor:cube
  B->>A: DESCRIBEACTOR
  A-->>B: hash, files and sizes
  loop up to 1 MB at a time
    B->>A: FETCHACTOR
    A-->>B: that piece
  end
  B->>C: start, following your app
  Note over A,C: You save a file
  A->>A: type check, replace your own
  A->>B: the list again
  B->>A: DESCRIBEACTOR, FETCHACTOR
  B->>C: replace in place, state kept
```

Position, size and who holds it are shared for free, and an app can share more
[with one call](development/shared-state.md). All of it goes from the copies to the owner's app and from there
to the others. With nobody touching anything that is one small message each way every 3 seconds.

## Screens, sound and control

```mermaid
flowchart LR
  subgraph S["Who shares"]
    CAP["capture"] --> ENC["encode once<br/>H.264"] --> PUB["own iroh endpoint"]
    AUD["computer's sound"] --> OPUS["Opus, 128 kbit/s"] --> PUB
    DS["displayShare<br/>checks the token"]
    INP["mouse and keyboard"]
  end
  subgraph W["Who watches"]
    DEC["decode on the GPU"] --> SCR["screen in the scene"]
    SND["speakers, 80 ms buffer"]
    CLK["laser and keyboard"]
  end
  PUB ==>|"MoQ, by share code"| DEC
  PUB ==> SND
  CLK -->|"INPUT, over the direct link"| DS --> INP
```

- Video has its **own connection**, so it does not hold up positions. The watcher gets a share code
  over the trusted link and connects with it. A share code is a secret: whoever has it can watch.
- The screen is encoded once however many watch, but sent to each of them, so upload grows with the
  number of watchers. The encoders' defaults are 8 or 12 Mbit/s, depending on the kind of capture.
- Capture runs while someone watches and stops after the last one.
- Clicks and keys only land on screens with **Allow remote control** on, and sound is only sent with
  **Share PC audio** on.
- When someone loses access, all streams restart with new codes.

## What it costs

| Traffic | Size | When |
| --- | --- | --- |
| Holder → owner | about 530 bytes per update, 48 kB/s at 90 per second | while held or thrown |
| Owner → each viewer | about 750 bytes per update, 67 kB/s at 90 per second | while held or thrown |
| Holding still | a small message every 0.4 s, if no frames are drawn | while held |
| A thing nobody touches | nothing | |
| Asking a friend which screens they share | a small request | every 5 s, every second while one is shown |
| App source | its files + a third, once per version | on share, and on every save |
| Sound | 128 kbit/s per listener | while someone listens |
| Video | 8 to 12 Mbit/s per watcher | while someone watches |

The message sizes are measured from the real encoding with made-up values. The rates per second
assume a 90 Hz headset. The rest are the defaults in the code, not measurements of a live session.

## Weak spots

1. **One queue per friend.** All messages to a friend share one ordered stream. A lost packet holds
   up everything behind it, and so does an app's source while it is being sent. Positions would be
   better as datagrams, where a late one is dropped.
2. **Positions are JSON.** A binary position would be roughly a tenth of the size.
3. **The owner is a single point.** A thing is gone when its owner leaves, and it feels as slow as
   the owner's connection.
4. **Every watcher costs the sharer upload.** Nobody passes video on.
5. **Overlapping GPS errors.** Two people can see the same thing a little apart, and nothing
   compares or corrects that.
6. **Nothing resends.** Stageforge does not promise that a message arrives, for example while an app is
   being replaced. Whoever needs that has to confirm and resend, as
   [shared state](development/shared-state.md) does.

## Where it is in the code

| Part | File |
| --- | --- |
| Who is in the instance | `mods/system/vrc/vrchatPresence.ts`, `mods/system/vrc/logParser.ts` |
| Handshake, trust, links | `petplay/peers.ts`, `classes/peerIdentity.ts` |
| What friends may ask for | `classes/remotePolicy.ts` |
| Messages between computers | `submodules/stageforge/src/lib/Remote.ts`, `PostalService.ts` |
| iroh | `classes/irohCarrier.ts`, `submodules/petplay_mediatransport/src/link.rs` |
| Topic server | `submodules/petplayserver/server.ts` |
| List of shared things | `classes/instanceManager.ts` |
| Position and holding | `classes/sharedScene/displayDelegate.ts`, `poseSmoothing.ts` |
| World and room | `classes/worldOrigin.ts`, `mods/system/vrc/worldOrigin.ts` |
| Shared apps | `petplay/sceneActors.ts`, `classes/sceneActors/` |
| Screens and sound | `petplay/displayShare.ts`, `petplay/householdDesktops.ts` |

To look at a live session: `deno task peer <name> …` and `deno task coop:verify`
([coop development](development/coop-dev.md)).
