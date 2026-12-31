# Toaster

PetPlay's toolkit for messages in space. PetPlay and mods bring the messages; Toaster shows them in
the headset, so that everything that handles messages looks, sounds and is set up the same way. It
is built in and on by default. While it is off, messages are not shown and the calls below resolve
to `false`.

| Surface | For | Send with |
| --- | --- | --- |
| HUD | short news at the edge of the view, after Garry's Mod's notices | `showHudMessage`, `mod.notice`, `logNotice` |
| World | chat lines, nameplates and labels at a place in the scene | `showSpatialMessage`, `spatialMessages` |
| App | a flat window with conversations and history | [not built yet](#later-chat) |

When it starts, its first notice is 🍞 "Toaster loaded", with the sound of a toaster popping.

## Sending messages

From any actor:

```ts
import {
  hideHudMessage,
  hideSpatialMessage,
  showHudMessage,
  showSpatialMessage,
} from "@petplay/classes/toaster.ts";
```

All options are in [`classes/toasterTypes.ts`](../../../classes/toasterTypes.ts). On both surfaces:

- `kind` picks the icon and sound: `generic`, `hint`, `undo`, `cleanup`, `warning` or `error`.
- `icon` takes any emoji instead. A text that starts with one (`"🔥 Reloaded"`) uses it as the icon.
- `seconds` is how long it stays. Without it a HUD notice takes the user's setting, and text in the
  world stays until it is hidden.
- `stays: true` keeps a HUD notice up until `hideHudMessage(id)`, for what the user has to act on.
- Sending the same `id` again updates the message.
- `sound` is one of Toaster's sounds by name, or a file of your own, see [below](#sounds).

### On the HUD

```ts
await showHudMessage({ icon: "🤝", text: `${name} connected` });

await showHudMessage({ id: "download", text: "Downloading", progress: 0.4 });
await showHudMessage({ id: "download", text: "Downloading", progress: 0.5 }); // moves the bar
await showHudMessage({ id: "download", icon: "✅", text: "Downloaded" }); // a new notice; the old one leaves
```

`progress: null` is "working on it", without an amount.

Notices are drawn over everything else of PetPlay's, also over a display or window that is nearer.

- Use a few words, and rarely: it interrupts someone in VR.
- A notice should not turn into another before someone's eyes. Keep its text and icon as they are
  while it is up: no percentages or counters in the text, the bar shows progress. When the state
  changes, send a new notice with the same `id`.

### Through the log

Occasional debug information goes to the log at the `notice` level, between `info` and `warning`,
which the HUD shows by default. It is then in the log as well:

```ts
// in a mod's start(mod); under the log category petplay.mods.<id>
mod.notice("Loaded {count} toggles", { count });
// in any other actor or module
import { logNotice } from "@petplay/classes/logging.ts";
logNotice(["mods", "my-mod"], "Tracker {n} lost", { n }, { kind: "error" });
```

The log hides people's names and has no progress, so text with either goes through `showHudMessage`.
Warnings and errors in the log already show on the HUD, as "The mod <id> ran into an error". Do not
send those twice.

### In the world

`position` is in metres in PetPlay's scene, the floor at y = 0. Messages with the same `group` stack
at one place, chat lines above their sender's nameplate:

```ts
const group = userId;
await showSpatialMessage({ id: `name-${userId}`, group, style: "nameplate", text: name, position });
await showSpatialMessage({ id: crypto.randomUUID(), group, style: "chat", text: line, position, seconds: 8 });
```

Code loaded into `webxr` can give a function for the position instead, asked every frame:

```ts
import { spatialMessages } from "@petplay/classes/mods/contributions.ts";
const remove = spatialMessages.set({ id, text, position: () => [x, y, z] });
```

### Sounds

Without `sound` a HUD message has its kind's. Any message can ask for one by name:

| `sound` | | The kind's sound for |
| --- | --- | --- |
| `bubble`, `bubble2`, `bubble3`, `bubble4` | water, each a little different | `generic` and `hint`, one of the four at random |
| `blip` | a short tick | `undo`, `cleanup` |
| `buzzer` | an electric buzz | `warning`, `error` |
| `toaster` | toast popping up | |

```ts
await showHudMessage({ text: "New song", icon: "🎵", sound: "bubble2" });
```

For a sound of your own, put a WAV, OGG or MP3 (not FLAC) in your mod's folder and give its URL.
Every sound plays from where its message is, at the user's volume:

```ts
const ding = new URL("./ding.ogg", import.meta.url).href;

await showHudMessage({ text: "Tea is ready", sound: ding });
await showSpatialMessage({ id, group, style: "chat", text: line, position, seconds: 8, sound: ding });
mod.notice("Tracker lost", {}, { sound: ding });
```

Keep it short; after 10 seconds it is cut off. HUD messages that come together make one sound, the
first one's. A file that cannot be played gives the kind's sound and a warning in the log. An edited
file is used from the next message on. `sound: false` is silent, and text in the world is silent
without `sound`; `true` there is the kind's sound.

### From a script

The `toaster` actor takes `SHOW` and `SHOWSPATIAL` over the control plane (`--agent-repl`):

```sh
curl -X POST http://127.0.0.1:3987/message -H 'content-type: application/json' \
  -d '{"target":"toaster","type":"SHOW","payload":{"icon":"🍞","text":"Hello"},"reply":true}'
```

## Not notifications

Messages and notices belong to the PetPlay ecosystem: PetPlay, its mods and its people.
Notifications belong to the OS shell: the desktop's and other tools' wait on the wrist, and stay
their own system (`pushToast`, `classes/environment/toastStore.ts`).

The two meet in one place. News that people should see even with Toaster off can be a toast with
`hud: { icon: "💾" }`: it goes to the HUD while Toaster is on, and to the wrist otherwise.

## Settings

**Settings -> Mods -> Toaster**, saved in `toaster.json` beside PetPlay's `settings.json`:

- **Messages:** each surface on or off, volume, time, emoji style, and samples to try.
- **Position:** the corner of the view and how far out it is.
- **Log:** the lowest log level shown, also per log category.

## How it works

| File | What it does |
| --- | --- |
| `actor.ts` | the `toaster` actor: holds the settings and follows PetPlay's log (`logTail.ts`) |
| `config.ts`, `problems.ts` | what of the log is shown, and warnings and errors in plain words |
| `inWebxr.ts` | in the scene's worker: takes every message and mounts the overlay |
| `notices.ts`, `motion.ts`, `hud.tsx` | the HUD: what is up, how it moves, drawing it |
| `spatialInbox.ts`, `spatial.tsx` | text in the world |
| `look.tsx`, `wrap.ts` | the look both share |
| `sounds.ts`, [`sounds/`](sounds/README.md) | the sounds, and where they are from |
| `page.tsx`, `positionPage.tsx`, `logPage.tsx` | the settings pages |

```sh
deno test -A --no-check mods/system/toaster
deno task playtest toaster
deno task playtest toaster-demo --video   # a video of it, with its sounds
```

## Later: chat

The measure of a general toolkit is a mod that replaces VRChat's chat: lines above people's heads,
and also a flat app with conversations and DMs, like Discord. It should be possible on Toaster
without drawing its own messages. Toaster has the looks, the places and the user's settings for
them. The chat mod has where messages come from and go to, who and where the people are, and what
is kept.

Nothing of this is built. What is missing:

1. **A message that is not tied to a surface.** Today a sender picks the HUD or a position. A chat
   line has a sender, a conversation, a time and a text, and the same line belongs above a head,
   in the app, and on the HUD when it is a DM.
2. **Conversations with history**, which the app reads and which outlive the seconds a line is shown.
   Whether they are written to disk is up to the chat mod, and off by default.
3. **Replies.** Messages only go in; a surface has no way to give typed text back to a mod.
4. **The app:** a list of conversations, one open conversation, the keyboard.

Decide the API of 1 to 3 together with the first mod that uses it.

PetPlay can write into VRChat's chatbox over OSC (`/chatbox/input`, 144 characters), but OSC does
not give it what others write. A replacement needs its own way to carry messages, such as PetPlay's
peers, and reaches only people who have it.
