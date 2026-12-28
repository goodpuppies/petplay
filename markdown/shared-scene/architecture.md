# Shared scene: instance managers and display delegates

Status: first integrated implementation, 2026-11-30. Hosted owner/replica delegates, manager-driven
remote display reconciliation, worldRH placement and video content acquisition are implemented.
Since 2026-12-26 one **Share with people here** toggle covers both this and the feed. `vrcPeers` owns a manager actor and introduces
manager addresses only through mutually trusted direct connections. Synthetic renderer and
multi-process Iroh tests cover the control path; real two-headset world alignment and streamed
video still need live validation.

Related: [RDP multiplexer/compositor](../rdp/multiplexer-compositor.md),
[what PetPlay is](../what-petplay-is.md), [coop development](../../docs/development/coop-dev.md),
[Stageforge](../../submodules/stageforge/README.md).

## Goal

“VR desktop overlay, but multiplayer”: enable **Share with people here** on a display and other PetPlay users
in that VRChat instance see the same screen in the same place. They do not manually subscribe to
a feed, spawn a window and line it up. Moving the shared display moves it for everyone; moving
around the room changes only the viewer's perspective.

A shared display is an object with identity, placement, appearance, interaction and a content
source. A feed is the content source. Several display objects can show one feed.

### One Share toggle

Sharing a display does both: it publishes the spatial object to the instance and the content as a
feed (`setSpatialNodeSharing` in `classes/environment/spatialGraph.ts`). Which one a viewer gets
depends on them, not on a choice the sharer has to make:

- With a known world position (the avatar's GPS) the screen shows where its owner put it, and any
  trusted viewer can move it unless its owner locked it. The move is kept in the owner's layout.
- Without one it is only in the list of feeds, with a notice; it is never put in front of them.
- A feed the viewer already shows on a display of their own does not also show in the world.

Sound (**PC sound**) and remote control (**Control**) are off until the sharer turns them on. Sound
is the machine's, not the window's, without VRChat and voice apps (`classes/voiceApps.ts`). A
viewer's panels hold it (`HOLDSOUND`/`RELEASESOUND` on `householdDesktops`) and it stops on both
sides when the last one lets go. The viewer's volume is kept per sharer (`sharedSoundVolumes`).

The two paths stay separate in the actor graph. The display's content names its owner's
`displayShare`, which is how a viewer finds the feed a shared screen belongs to
(`feedOfSharedScreen`). `deno task playtest share` covers both ends.

## Actor and module graph

Legend: rounded nodes are actors with actor IDs; rectangular nodes are ordinary modules.
Actors can share a worker. Solid arrows are actor messages; thick arrows are negotiated
transports; dotted arrows are discovery or media paths. The graph below is the target design,
including components that are not implemented yet.

```mermaid
flowchart TB
  TOPIC[(Topic service)]
  subgraph A[Participant A]
    PA([vrcPeers A])
    MA([instanceManager A])
    FA([Remote feed management A])
    SA([Capture / media source A])
    subgraph WA[webxr A worker]
      XA([webxr A])
      LA[Display wrapper A: view + interaction + media binding]
      DA([displayDelegate A: authoritative])
      OA[Authoritative display model]
      XA --- LA
      LA --- DA
      DA --- OA
    end
    PA -->|admitted manager introductions + instance context| MA
    MA -->|construct / reconcile local representations| XA
    XA -->|publish / withdraw delegate| MA
    DA -.->|acquire content| SA
    FA -.->|ordinary RDP feeds| XA
  end
  subgraph B[Participant B]
    PB([vrcPeers B])
    MB([instanceManager B])
    subgraph WB[webxr B worker]
      XB([webxr B])
      RB[Display wrapper B: view + interaction + media binding]
      DB([displayDelegate B: replica])
      CB[State cache + interpolation + pending interaction]
      XB --- RB
      RB --- DB
      DB --- CB
    end
    PB -->|admitted manager introductions + instance context| MB
    MB -->|remote object directory| XB
  end
  PA -.-> TOPIC
  PB -.-> TOPIC
  PA <-->|existing peer connection + manager addresses| PB
  MA <-->|object directory snapshots and changes| MB
  DB <-->|subscribe / commands / authoritative state| DA
  DB <==>|optional display state/input transport| DA
  SA -.->|negotiated encoded media| RB
```

There is one manager for each participant's local view of the instance. There is no room-wide
manager hosting everyone's state. Managers publish their own objects and learn other managers'
objects. The owner of each object remains authoritative.

## Responsibilities

| Piece | Location | Owns | Does not own |
| --- | --- | --- | --- |
| Peer discovery and trust | Existing `petplay/vrcPeers.ts` | Instance membership, peer identity/trust, connections, introduction of manager IDs | Individual display state or rendering |
| Instance manager | `petplay/instanceManager.ts`, implementation in `classes/instanceManager.ts` | Published object directory, peer directory exchange, local-client notifications and graph reconciliation | Pixels, per-frame poses, desktop input injection |
| Display wrapper | `classes/sharedScene/display.ts`, with `classes/environment/useLocalDisplayDelegate.ts` as the first local adapter | React view, interaction handles, media binding and local presentation choices; consumes a local delegate interface | Replication protocol and peer discovery |
| Authoritative display delegate | `classes/sharedScene/displayDelegate.ts`; intended to be hosted in the owning `webxr` | Interface to the authoritative model, command validation, subscribers, accepted-state publication and media negotiation | Instance membership and other objects' state |
| Replica display delegate | Same module; intended to be hosted in the viewing `webxr` | Connection to the owner, replicated state cache, interpolation, pending interaction feedback and reconnection | Independent authority over shared state |
| Authoritative display model | Module inside the owning `webxr`, accessed by its delegate | Accepted display properties, placement and interaction state | Peer discovery and local-only presentation preferences |
| Remote feed management | Narrowed role of `householdDesktops`; eventual name TBD | Source/feed discovery, acquisition and receiver lifetime for ordinary RDP content | Instance object directory and shared placement |
| Capture, encoder and input actors/helpers | Existing RDP/media pieces | Capture, encoded streams, feed lifetime, OS input | Shared-object graph semantics |

The manager asks `webxr` to create or remove representations. It does not execute React or
construct hosted PostMan instances in another worker. Each `webxr` constructs a display wrapper
with a local delegate in the appropriate role. The authoritative delegate's handlers can close
over the local display model; the replica delegate encapsulates its connection to that owner.

`displayDelegate` means “interface to one thing.” `instanceManager` means “coordinate a graph of
things.” Keep that distinction in naming.

## Stageforge execution model

The first `new PostMan(state, handlers)` in a worker is its primary actor. More PostMan instances
create separately addressable hosted actors in that worker. Each instance has its own state,
handlers, identity, bound clients and transport scope. Existing static PostMan and Transport
APIs still use the primary actor.

```ts
// Delegate factories are implemented; createDisplay is the planned renderer wrapper.
// Inside webxr A:
const ownedDelegate = createOwnedDisplayDelegate(objectId, initialPose);
await ownedDelegate.ready;
const ownedDisplay = createDisplay({ delegate: ownedDelegate });
// Publish the stable object ID and ownedDelegate's actor ID through manager A.

// Inside webxr B, after receiving that descriptor from manager B:
const replicaDelegate = await connectDisplayDelegate(ownerDelegateActorId);
const remoteDisplay = createDisplay({ delegate: replicaDelegate });
```

There are no serialized mailboxes. Async calls can overlap; handlers get the incoming message
as their second argument and read `message.address.fm`. Sharing a worker shares the execution
and failure boundary. It does not provide crash isolation.

Stageforge proxies provide a route to A's existing delegate actor ID. They do not implement
B's local delegate. B constructs a replica delegate that uses that route and owns the local
replication behavior. Both delegates are shown as hosted actors in the target graph; the display
wrappers themselves are ordinary modules/React components. A replica has its own local actor ID
when actor-addressed updates or transport negotiation need one; it does not register a second
authoritative actor under A's ID or republish the object as B-owned.

Each PostMan has `transports.registerKind`, `accept`, `open` and `list`. Hosted scopes start with
`messageport`; additional kinds must be registered on the actors using them. Same-worker actor
messages route locally with asynchronous structured-clone semantics. This allows delegates
inside an IPC worker to exchange MessagePorts without crossing its process boundary.

### Remote proxy path: verified headlessly

`connectDisplayDelegate(ownerActorId)` assumes a Stageforge route already exists; it does not dial
peers or attach a proxy itself. Manager `ADDCONTACT` introductions establish that route. B then
constructs its own local replica actor, which is distinct from the hub's external proxy entry for
A's authoritative delegate. Its `SUBSCRIBE` message crosses that proxy; receiving the message
lets A's hub learn B's replica route automatically. Subscription replies and later `DISPLAY_STATE`
pushes use that return route.

`classes/sharedScene/displayDelegate.remote.test.ts` exercises this with two independent Deno
processes and native iroh loopback endpoints, using PetPlay's actual remote-message policy. Only
manager actor IDs are attached initially. The test checks that publication creates an external
`iroh` delegate proxy before B constructs its replica, that A learns an external replica return
route, and that grab arbitration, pose/release updates, delegate replacement and directory
withdrawal work across hubs. Delegate actors never join a topic.

The test explicitly allowlists and connects the trusted test endpoints through local orchestration.
It verifies the remote actor/proxy path, not VRChat discovery, a two-machine network/NAT path,
media delivery or rendering. Automatic peer introductions and graph cleanup in the running
application still need integration.

### Local renderer adapter: opt-in proof

`Display` wraps either delegate role with presentation access and interaction status: idle,
acquiring, grabbed, locked (with the holder ID), or error. It blocks movement until acquisition
succeeds and releases locally immediately. The existing React display view remains responsible
for presentation; its scene adapter binds the wrapper to pmndrs grab handles and presents the
lock icon on denial. The handle store is rebased after a delayed grant so pre-grant hand movement
does not become an initial jump.

Start PetPlay with `--shared-scene-local`, or set `PETPLAY_SHARED_SCENE_LOCAL=1`, to put the first
free-standing local monitor display on this path. Other displays and ordinary feed handling keep
their existing paths. Removing the option on the next launch disables the proof; there is no
expiry or automatic shutdown of the running application.

The local proof uses the display target's parent coordinate frame and recreates its unpublished
delegate when the graph commits an external layout change or snap. It does not publish that pose
to remote peers. Shared world-coordinate conversion and preserving a published delegate across
layout edits must be implemented before enabling this path for instance sharing.

`deno task playtest shared-scene` enables the adapter in an isolated `--novr` test server and runs
the real synthetic-pointer smoke path: delegate construction, laser movement, two-hand resize,
typing and settings. It needs the same graphical-session environment as other playtests. The
runner supplies the flag before the scene mounts; setting it after mount is insufficient for
memoized display subtrees.

## Discovery and object identity

Topics provide the coarse rendezvous between participants/machines. Once peers are connected,
introduce manager IDs through those connections. Managers and display delegates do not each
need their own topic.

The first manager contract describes each object using:

```ts
type InstanceObject = {
  id: string;           // Stable within the publishing manager's object namespace.
  kind: string;        // Initially "display"; managers need not understand its state.
  delegate: ActorId;    // Current interface actor; can change after a host reload.
};
```

The remote lookup key is `(manager actor ID, object ID)`, so two people can both publish
`screen-1`. An actor ID is a route to the current implementation, not the durable identity of
the display. Preserve the object ID when replacing a delegate during a local `webxr` reload.
Restoring objects across a manager restart will need a stable participant identity in the key;
that is not implemented in the first directory protocol.

Publishing does not start a new capture for every viewer. The delegate describes or negotiates
the content source, and existing media/feed machinery manages its actual lifetime. Metadata
arrival should be sufficient to create a representation even if its first video frame is pending.

## Manager contract: first implementation

These messages are implemented in `classes/instanceManager.ts`. The actor entry point is
`petplay/instanceManager.ts`. It does not yet start automatically in PetPlay.

| Message | Caller | Meaning |
| --- | --- | --- |
| `SET_CONTEXT { instanceId, peers }` | Local discovery controller | Set current instance and admitted remote manager IDs; remove departed peers' objects immediately |
| `ATTACH_CLIENT { actorId }` | Local bootstrap/controller | Register a consumer/publisher such as `webxr`; immediately send its current remote directory |
| `DETACH_CLIENT { actorId }` | Local bootstrap/controller | Remove the consumer and withdraw objects it published |
| `PUBLISH { instanceId, object }` | Registered local client | Add or replace that client's object descriptor |
| `UNPUBLISH { instanceId, id }` | Publishing local client | Withdraw its object |
| `REFRESH` | Local controller | Exchange snapshots with admitted managers, including explicit retry after a failed exchange |
| `SYNC { instanceId, subscription }` | Admitted peer manager | Subscribe to this directory and receive a current snapshot |
| `DIRECTORY { subscription, directory }` | Admitted peer manager | Push a replacement snapshot for an existing subscription |
| `INSTANCE_OBJECTS { instanceId, revision, objects }` | Manager → local clients | Full current remote-object set, with publishing manager IDs |
| `STATUS` | Local inspection | Current local/remote objects and peer synchronization errors |

Local management methods are denied over remote connections. `SYNC` and `DIRECTORY` require a
trusted/direct connection under PetPlay's policy; the manager also checks the admitted sender
and exact instance context. Receiving a directory never grants peer trust.

Snapshots contain an instance ID, directory epoch, revision and object descriptors. Revisions
order changes within an epoch. Subscription tokens change when a peer is removed and admitted
again, so pushes from its old subscription cannot resurrect removed objects. Synchronization
results are discarded if the local peer/context entry was replaced while the request was pending.
A changed remote directory epoch triggers a fresh synchronization rather than blindly accepting
an unsolicited reset.

The initial implementation uses complete snapshots. Display counts are small, and explicit
replacement makes add/remove/reconnect behavior easy to inspect. Introduce deltas only if
measurements show directory traffic matters. High-frequency object state never belongs here.

`ADDCONTACT` introductions accompany published delegate IDs so the receiver can resolve actor
routes. The managers do not relay subsequent display calls.

Changing instance clears local publications and remote directories. Local clients must explicitly
publish into the new context. A future context-generation field should also fence delayed local
publish requests when leaving and rejoining the same instance ID.

## Symmetric displays and delegate roles

Every display wrapper consumes a local delegate through the same interface. The owner/replica
difference lives inside that delegate, rather than branching throughout rendering and interaction.
The delegate abstraction exists on both machines, while accepted shared state has one owner.

```ts
// Implemented local interaction interface; mutable property operations remain planned.
interface DisplayDelegate {
  snapshot(): DisplaySnapshot;                  // Cached accepted state.
  presentationPose(): DisplayPose;               // Immediate local feedback.
  subscribe(onChange: () => void): () => void;
  beginGrab(): Promise<GrabResult>;               // Wait for the owner's grant.
  updateGrab(pose: DisplayPose): void;            // Immediate local motion and send.
  endGrab(pose?: DisplayPose): void;              // Immediate local release and send.
  dispose(): Promise<void>;
}
```

These are local application methods, not the final actor wire protocol. A's implementation
validates commands against its authoritative model and publishes accepted state. B's implementation
maintains a cache, sends commands to A, and reconciles incoming accepted state. `snapshot()` reads
locally available state on either machine; the render loop does not perform a network RPC to read
each frame. Connection establishment supplies the initial snapshot before the replica is ready.

Pending/predicted state is distinct from accepted state. B can provide immediate feedback for an
interaction, but only A can accept the shared mutation. Rejection or correction reconciles that
feedback. Local commands on A use the same validation rules as remote commands on B. Colocation
can avoid a message hop; it must not bypass interaction ownership.

The wrapper owns view construction, handles, media presentation and local visibility. Its delegate
encapsulates subscription ordering, transport use, command forwarding and reconnection. The manager
only introduces or replaces the owner endpoint and requests display construction/removal. Neither
the manager nor the wrapper needs to implement the replication protocol.

Disposing B's wrapper disposes its replica, unsubscribes and releases its media reference. It does
not destroy A's authoritative delegate or stop sharing for everyone. Stopping sharing on A withdraws
the published object and closes its sharing interface; A's private display can remain visible.
Reconnect policy belongs to the replica: it may retain the last accepted snapshot and expose a
reconnecting state, then replace its cache after synchronization. Retaining a snapshot does not
allow offline commands to become authoritative or replay into an unrelated owner incarnation.

## Display delegate contract: first implementation and planned extensions

The authoritative and replica roles expose the same local operations. Their actor messages and
transports carry subscriptions, commands and accepted state between B and the single owner A.
The first protocol implements pose state and grab arbitration. `SUBSCRIBE` returns an initial
snapshot and registers the caller's subscription token; `DISPLAY_STATE` pushes accepted updates.
`BEGIN_GRAB` is request/reply and returns a grant token or a denial (`locked` includes the current
holder, allowing the wrapper to show a lock icon). `UPDATE_GRAB` and `END_GRAB` are sends carrying
the token, sequence number and pose. `UNSUBSCRIBE` releases that replica's grab; `DISPLAY_CLOSED`
disables commands when the owner shuts down gracefully. Snapshots also include immutable content
kind, name, pixel resolution and physical panel size. `ACQUIRE_CONTENT` returns an Iroh share code
and crop after the owner acquires a local capture lease; `RELEASE_CONTENT`, unsubscribe and owner
shutdown release that lease. Failed or cancelled acquisitions release their late leases. General
property operations below remain planned.

| Operation | Result |
| --- | --- |
| Subscribe / unsubscribe | Initial display snapshot, followed by ordered authoritative updates |
| Describe or acquire content | Source/feed information and negotiated media setup |
| Begin grab | Granted or rejected interaction, with a new grab generation |
| Update grab | Candidate transform tagged with grab generation and sequence |
| End grab | Release locally immediately; send final pose and release token to the owner, which commits and publishes accepted state |
| Set properties | Apply allowed size/appearance changes and publish accepted state |
| Desktop input | Forward permitted pointer/key input to the source's input actor |

`endGrab` does not wait for a final acknowledgement. The local presentation keeps the final pose
until accepted release state arrives; another participant can acquire only after the owner has
processed release. Ending a grab while acquisition is pending cancels that local attempt and
releases a grant if it arrives afterwards. Stale tokens, non-increasing sequences, foreign senders
and invalid poses cannot mutate the authoritative state. Graceful replica/host disposal releases
a held grab. A grab is also a lease (`DEFAULT_GRAB_LEASE_MS`, 1.5 s on the owner's clock): every
update renews it, a holder keeping still sends `RENEW_GRAB` every 400 ms, and the owner releases a
grab whose holder went silent, so a crashed or disconnected holder can't lock the display. A
holder whose grab expired returns to idle. Reconnection still needs lifecycle integration.

The local and remote interaction paths must converge on the same authoritative model. The
replica holds a replicated cache and may hold separate predicted state, but it cannot independently
commit shared state. Local pointer tracking and immediate visual feedback stay near the render
loop; they need not wait for a worker or network round trip on every frame.

Moving a display and controlling its computer are separate permissions. Start with owner-only
movement and view-only sharing. Add shared movement by granting one participant control of the
transform at a time. Two hands from that participant can still resize. Old grab generations
and out-of-order updates must not overwrite a newer grab or final placement.

Lasers are shared the same way, outside the snapshot: a participant's laser on a shared display
goes to the owner as `POINTER` (display-frame hit point and ray origin, at most 30 Hz, `null` on
leave), and the owner relays the set to every subscriber as `DISPLAY_POINTERS`, dropping one not
refreshed for 1 s. Each viewer draws the others' as a beam, cursor and name label
(`classes/environment/sharedPointers.tsx`) in a colour hashed from the name. Grabs carry the
holder's name too, so a denied grab's lock says who holds the display. Names are self-reported
display labels (the VRChat display name from `vrcPeers`, else the host name), not identities.

## Shared coordinates and smooth movement

Shared placement is expressed in VRChat world coordinates. Each viewer converts that placement
into their own OpenVR standing/playspace coordinates using its local alignment. Existing
`classes/worldOrigin.ts` (and the VRChat solver in `mods/system/vrc/origin/solver.ts`) provide the relevant conversions; the accuracy of the live
alignment still needs independent end-to-end verification.

A stationary screen should remain in the room while either person walks, turns, teleports or
recenters. Those actions update a viewer's world-to-playspace transform, not the shared screen's
world transform. Never broadcast a calibration correction as if someone moved the display.

The participant holding a permitted grab sees immediate motion. Everyone else (replicas, and the
owner while a remote participant holds) plays the accepted poses back slightly behind real time and
interpolates between them (`classes/sharedScene/poseSmoothing.ts`): linear position and scale,
slerped orientation, a delay adapted to the measured arrival interval and jitter (30-200 ms),
settling on the last pose without extrapolating. Arrival times are each viewer's own clock.
Release sends a final committed pose. Packet sequence numbers and grab generations establish
ordering; wall-clock timestamps from different machines do not. Update-rate limits and
prediction remain measurement decisions.

The first version uses world-anchored displays. Head/wrist attachments need explicit shared
anchor semantics before being enabled. Physical size is shared; per-viewer hiding, stream quality,
selection outlines and comfort presentation remain local. “Bring a copy closer” creates a private
representation rather than moving the room's screen for everyone.

## Sequences

### Share a display in the instance

```mermaid
sequenceDiagram
  participant XA as webxr A
  participant DA as displayDelegate A (inside webxr A)
  participant MA as manager A
  participant MB as manager B
  participant XB as webxr B
  participant DB as displayDelegate B (replica inside webxr B)
  XA->>DA: Construct authoritative delegate and local display wrapper
  XA->>MA: PUBLISH object ID + delegate actor ID
  MA->>MB: Introduce delegate route; DIRECTORY snapshot
  MB->>XB: INSTANCE_OBJECTS includes new display
  XB->>DB: Connect replica delegate; construct display wrapper
  DB->>DA: Subscribe and acquire content
  DA-->>DB: Initial accepted state and media description
  DB-->>XB: Local snapshot and change notifications
  Note over DA,DB: Delegates exchange commands/state directly; managers stay out of the data path
```

### Stop sharing or replace the renderer

Stopping sharing withdraws the object from the manager and disposes the delegate. Remote managers
notify their local clients, which dispose the affected wrappers and replica delegates, unsubscribe,
release media and remove representations. Ordering
and idempotent cleanup must tolerate the delegate disappearing before the withdrawal arrives.

A `webxr` restart removes its hosted delegates. The manager survives as a separate worker. After
`webxr` comes back, restore display models, create delegates and republish the same object IDs
with their new actor IDs. B reconnects or replaces its replica delegate for the same object, while
its display wrapper retains appropriate local presentation choices. The new owner incarnation
requires a fresh snapshot and invalidates pending commands/grab generations from the old one. Detecting host loss and deciding when to retain a reconnecting placeholder
are integration work, not behavior already provided by the directory actor.

Leaving the instance or untrusting a participant removes its manager from the admitted set and
removes all its objects locally. Media and interaction cleanup follow that removal. Returning
requires a new subscription and current snapshot; stale traffic cannot restore a previous view.

## Migration from the existing implementation

Today `petplay/main.ts` constructs `householdDesktops`, `displayShare` and `vrcPeers`.
`householdDesktops` manages remote feed outputs and receiver actors. `webxr`'s scene discovers
those outputs through `classes/environment/remoteDisplayFeeds.ts`, with spatial synchronization
spread across the scene and sharing actors. A display is currently a spatial-graph record plus
React `DisplayInstance`, not an independently owned display actor.

Use those components as working references. Keep ordinary feed sharing and capture running while
introducing the object path. Move instance-specific discovery and shared placement out of the
feed manager as their replacements pass end-to-end tests. Eventually narrow/rename
`householdDesktops` to describe its remaining feed-management role. Do not rename it to
`instanceManager` and inherit all its feed-specific assumptions.

RDP already separates graph construction (`rdp/rdp.ts`), service-address exchange
(`rdp/liaison.ts`) and long-lived feed management (`rdp/mediaMux.ts`). Reuse that separation;
the new manager is not a replacement media multiplexer or a room-wide rendering host.

## Implementation phases and verification

1. **Stageforge instances and transports — implemented locally.** Hosted PostMan identities,
   sender-safe messaging, per-instance transport scopes, same-worker routing and cleanup.
   Tests cover thread/process workers, MessagePort and WebSocket negotiation, and cancellation.
2. **Instance manager directory — first implementation.** Explicit context, admitted peers,
   object publication, snapshot subscriptions and client notifications. Headless actor tests
   cover replacement, publisher ownership, withdrawal, peer removal and instance changes.
   Peer setup and refresh are explicit; there is no background retry mechanism yet.
3. **Discovery/lifecycle integration — first implementation.** `vrcPeers` constructs its manager,
   sends its address in `DIRECTOFFER`, attaches that route after mutual trust/direct admission,
   and updates the manager context on instance and membership changes. It attaches `webxr` when
   assigned. Pending remote refreshes cannot block local removal. Individual delegates stay off
   topics. Automatic renderer-loss detection/republication after a supervisor replacement remains
   integration work; an explicit reassignment republishes registered displays.
4. **Display delegates — first interaction implementation.** Owner and replica expose the same
   local API over actor messages, with cached accepted snapshots, immediate presentation feedback,
   async grant/lock decisions and immediate release. Tests cover competing grabs, stale updates,
   cancelled acquisition and graceful disposal. Remote grabbing requires an explicit owner policy;
   the default is view-only. Grab leases and replica interpolation are implemented; reconnection
   and mutable properties remain planned.
5. **Display and media integration — first implementation.** The existing opt-in local proof
   remains; shared displays use a published world-space owner delegate. Replica views construct a
   native `remoteMediaOverlay` receiver from the content capability and bind its crop, aspect and
   pose through `DisplayInstance`. Capture remains in `desktopSource`; feed leases keep an
   instance viewer from stopping a legacy feed user and close an otherwise unused encoder when
   the last instance lease goes away. Receiver removal disposes its native actor and capability.
6. **World placement — conversion implemented, physical verification pending.** Matrix tests and
   the renderer proof cover translation, yaw, avatar scale and parent frames. Check screens on two machines while
   users walk, turn, teleport, recenter and change avatar scale. Diagnose alignment separately
   from replicated object motion.
7. **Shared interaction — first visible proof.** Synthetic pointers exercise granted and denied
   grabs through remote wrappers, lock feedback, immediate movement/release and accepted final
   poses. Delegate tests cover generation/sequence fencing. Input permissions beyond the test
   grab policy, abrupt disconnect recovery and private copies remain planned.
8. **Multiplayer benchmarks — planned.** Measure interaction RTT distributions, update freshness,
   bandwidth, CPU/memory and behavior under concurrent media/transfers. Label LAN, tailnet,
   public UDP and relay paths explicitly; an iroh “direct” path may still use Tailscale.

The first visible milestone is: A shares a display; B automatically sees one screen in
the same place; A moves it smoothly; it remains fixed in the room when either person moves;
stopping sharing or leaving removes it and releases its receiver resources.


## Testing with a synthetic instance participant

`petplay/sharedSceneFakePeer.ts` substitutes for the admitted participant that `vrcPeers` will
introduce later. It creates two real manager actors with the same explicit instance context,
attaches `webxr` to one, and publishes an authoritative display delegate from the other. No
VRChat client or SteamVR driver is started or reconfigured. Its synthetic membership bypasses
VRChat discovery and trust negotiation; it does not prove either of those integrations.

The normal directory path drives `classes/sharedScene/remoteDisplays.ts`, which constructs a
local `Display` wrapper around a hosted replica delegate. `RemoteDisplayLayer` renders that
wrapper's presentation pose and sends grab commands through it. Replacement/removal fences late
connection results and disposes old replicas. Updates are accepted only from the renderer's
assigned manager. Synthetic objects can render a coloured test pattern. Real published displays describe their
video, lazily acquire a capability and construct a receiver. All delegate poses now use worldRH;
owner and replica convert through the live VRC origin on each frame, including orientation and
scale. An unknown origin prevents owner publication and hides remote placement rather than
silently using local coordinates. Physical multi-machine alignment still needs headset testing.

With PetPlay running with `--agent-repl` (default local port 3987):

```sh
deno task shared-scene:fake start
deno task shared-scene:fake move 0.8 1.8 -1.7
deno task shared-scene:fake hold       # fake owner wins; your squeeze shows a lock
deno task shared-scene:fake wander     # hold and keep moving it (optional RADIUS PERIOD)
deno task shared-scene:fake release    # your squeeze can now acquire and move it
deno task shared-scene:fake replace
deno task shared-scene:fake leave
deno task shared-scene:fake rejoin
deno task shared-scene:fake status
deno task shared-scene:fake stop
```

`--port=...` selects another local agent REPL. `start --instance=...` selects an explicit context;
otherwise it uses the local VRChat instance ID when available, or a synthetic context. That ID
is a label for these two test managers, not a claim that another real client joined. Starting
temporarily substitutes a private manager pair in the renderer and restores its previous manager
on stop. The real peer-discovery manager continues in the background. The fake also connects to
local published displays and, by default, acquires their video with a headless native receiver;
`status` reports receiver health/frame counts. The automated controller fixture disables actual
video reception and checks acquisition against a mock source. The participant stays until explicit
`stop`, actor shutdown, or PetPlay shutdown.

### Across machines over real Iroh

`utils/shared-scene-remote-hub.ts` is a headless hub with an instance manager and a synthetic
participant (`petplay/sharedSceneRemoteFake.ts`) that owns a test-pattern display. Run it on the
other machine from a PetPlay checkout (it needs only Deno and `dist/native/.../petplay-media` for
Iroh), e.g. as a user unit:

```sh
systemd-run --user --unit=petplay-remote-fake --collect -p WorkingDirectory=$HOME/git/petplay \
  ~/.deno/bin/deno run -A --no-check utils/shared-scene-remote-hub.ts
```

Then, from the machine running PetPlay (control goes over SSH to the hub's loopback port 47811):

```sh
deno task shared-scene:remote start [--host=ellie@cachyos]  # allow + connect Iroh, pair managers
deno task shared-scene:remote place      # republish the panel 1.5 m in front of your head
deno task shared-scene:remote wander     # it holds, moves and points at the panel
deno task shared-scene:remote status     # what it sees, Iroh connections
deno task shared-scene:remote stop [--hub]
```

Measured 2026-11-30 (Iroh path from the link's `path` events; `PETPLAY_LINK_DIRECT_PATH` on the
remote forces one: `relay`, or an `ip:port` to bind):

| Peer | Path | Pairing | RTT |
|---|---|---|---|
| Laptop, same LAN | direct over Tailscale (default) | 351 ms | 3-4 ms |
| Laptop, same LAN | direct over the LAN (bound to its LAN IP) | 376 ms | 2-3 ms |
| Laptop, same LAN | relay only (n0 `euc1`) | 523 ms | 145-150 ms |
| Windows, another network | direct, holepunched to the public IP | 1.6 s | 32-39 ms |

On Windows the hub must be started detached (e.g. `Win32_Process` Create), since OpenSSH ends
a session's processes when it closes; `ssh host curl` reaches its control port with curl.exe.

The pairing is explicit (both endpoints allowlisted, `CONNECT_DIRECT` introducing only the
managers), standing in for `vrcPeers`' trust handshake. Display delegates, replicas, grabs,
lasers and names then route over Iroh as they would between two people.

Automated verification:

```sh
deno task check
deno test -A --no-check classes/sharedScene/remoteDisplays.test.ts \
  classes/sharedScene/displayDelegate.test.ts classes/instanceManager.test.ts \
  classes/sharedScene/displayDelegate.remote.test.ts \
  classes/sharedScene/worldPose.test.ts classes/sharedScene/displayMedia.test.ts \
  classes/sharedScene/feedLeases.test.ts tests/peers/vrcPeers.test.ts
deno task playtest shared-scene-peer
```

The playtest launches an isolated `--novr` server using scratch settings/layout and synthetic
controller input. It checks automatic appearance, owner movement, denied/granted local grabs,
accepted release, delegate replacement, leave/rejoin and cleanup. The separate remote test runs
two independent hubs over native Iroh, introducing only manager routes initially and constructing
replicas automatically from their directories. It verifies external delegate/return routes, grab
arbitration, pose convergence, replacement and withdrawal. This loopback transport test does not
measure WAN/relay performance or multi-machine coordinate alignment.


### Current validation limits

The avatar's live `petplay-origin-v2` transform and the active instance/manager attachment were
inspected in the running VR session. Automated tests cover publication/withdrawal from the local
toggle state, capability acquisition, receiver lifecycle, transform conversion under changing
origins, manager introduction through mutual trust, and removal on departure. These checks do
not prove decoded pixels in a second headset, long-haul media recovery, atlas crop changes,
interpolation, abrupt host loss or comfort while moving through a real world. Actual published
displays currently grant movement only to their owner; fake displays explicitly permit remote
grabs for arbitration tests. Desktop input permission remains a separate feed-sharing feature.
