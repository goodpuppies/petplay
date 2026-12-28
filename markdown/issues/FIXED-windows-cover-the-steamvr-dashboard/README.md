# PetPlay's windows cover the SteamVR dashboard

Status: fixed 2026-12-28 (`OpenVrNativeOverlays.yieldToDashboard`); awaiting a check in the headset

## What happens

With the SteamVR menu open, displays, panels and lasers that are nearer than it draw over it.

## Cause

SteamVR draws overlays by sort order, and equal orders back to front by distance. The dashboard's
overlays have order 0 (read from a running SteamVR), the lowest there is. Panorama mode moved behind
an open dashboard (`74f36bb`, 2026-11-25), but native overlays, added two days later (`9ee43c8`), did
not: their windows have order 0 at their real distance, their lasers and hands order 2 and 3.

## Fix

While `IsDashboardVisible()`, each native quad takes order 0 and is placed 4 m further away along the
line of sight from where the head was when the menu opened, enlarged to look the same size. Quads
attached to a hand are placed in the room for that time. Closing the menu puts everything back.

If the menu can be set further away than 4 m, raise `BEHIND_DASHBOARD_M`
(`classes/openVrNativeOverlays.ts`).
