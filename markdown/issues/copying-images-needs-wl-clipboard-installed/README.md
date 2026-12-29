# Copying an image needs `wl-clipboard` or `xclip` installed

Status: open (2026-12-29)

## What happens

Hands Frame (`mods/utilities/hands-frame/`) puts a picture on the clipboard with
`copyImageToClipboard` (`classes/clipboard.ts`). On Linux that runs `wl-copy` or `xclip`. A desktop
without either, such as a default KDE Plasma install, cannot copy the picture; the mod then keeps the
file and says where it is.

Text has a way around it on KDE: `rdp/classes/input/linuxTextTyper.ts` asks Klipper over D-Bus.
Klipper's `setClipboardContents` takes only text.

## Expected

Copying images works on KDE Plasma (Wayland) with nothing but what ships with PetPlay.

## Notes

- KWin lets a program without a focused window set the clipboard through the data-control protocol
  (`ext_data_control_v1`, `zwlr_data_control_v1`), which is what `wl-copy` uses. The program has to
  stay alive to hand the data over until something else is copied.
- `submodules/screen-streamer` is a Rust helper that ships with PetPlay and already depends on
  `wayland-client`, so it is a likely home: a `clipboard` command that reads a PNG on stdin.
- An X11 selection through XWayland is probably no way around it: KWin is believed to take those only
  while an X11 window has focus. Not tested.
- `copyTextToClipboard` could use the same helper.
