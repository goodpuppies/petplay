# Toaster

The `toaster` mod (`mods/toaster/`, called HUD Messages until v0.0.82) is PetPlay's general toolkit
for messages in space. PetPlay and mods bring the messages; Toaster shows them, so that everything
that handles messages looks, sounds and is set up the same way. How to use it is in
[the modding guide](../docs/modding/README.md).

A mod that replaces VRChat's chat is the measure of "general": lines above people's heads in the
world, and also a flat app with conversations and DMs, like Discord. Nobody is building that mod
yet. It should be possible on Toaster without drawing its own messages.

## Who does what

- **Toaster:** how messages look and sound, where they are, the user's settings for that, and
  the surfaces below.
- **The mod with the messages:** where they come from and go to (VRChat, PetPlay peers, Discord),
  who the people are, where they stand, and what may be kept.

## Surfaces

| Surface | For | State |
|---|---|---|
| HUD notices | short news at the edge of the view | `showHudMessage`, `logNotice` |
| Text in the world | chat lines, nameplates, labels | `showSpatialMessage`, `spatialMessages` |
| App | a 2D window with conversations, history and a text box | not built |

## What a chat needs that is missing

1. **A message that is not tied to a surface.** Today a sender picks the HUD or a position. A chat
   line has a sender, a conversation, a time and a text, and the same line belongs above a head,
   in the app, and on the HUD when it is a DM.
2. **Conversations with history**, that the app reads and that outlive the seconds a line is shown.
   Whether they are written to disk is a decision of the mod with the messages, off by default.
3. **Replies.** Messages only go in; a surface has no way to give typed text back to the mod.
4. **The app surface**: a list of conversations, one open conversation, the keyboard.

Not in Toaster's hands: PetPlay can write into VRChat's chatbox over OSC (`/chatbox/input`, 144
characters), but OSC does not give it what others write. A replacement needs its own way to carry
messages, such as PetPlay's peers, and reaches only people who have it.

## Decided

- **Notifications stay their own system** (2026-12-26). Messages and notices belong to the PetPlay
  ecosystem: PetPlay, its mods and its people. Notifications belong to the OS shell: the desktop's
  and other tools', waiting on the wrist (`classes/environment/toastStore.ts`).
- The chat parts above are built later. Decide the API of 1 to 3 with the first mod that uses it.
