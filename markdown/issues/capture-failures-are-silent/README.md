# Capture failures are silent: the screens freeze and nothing says why

Status: open (2026-12-26; the case below is fixed in v0.0.86, the error handling is not)

## What happens

Report `PP-FA5ZAB` (NixOS, OpenXR, v0.0.85): the desktop in VR was frozen, and resetting and picking
the screens again did not help. The desktop was 5120x2520, 49 MiB per frame. The shared memory to the
renderer took at most 40 MiB, so `DesktopFrameShmWriter.writeFrame` returned `false` for every frame.

This should not have happened, and when it did, it should have been obvious. Instead:

- nothing was logged, and no message was shown;
- the caller ignored the `false`;
- health looked fine: `capturePhase: "streaming"`, `lastError: null`, and `captureFramesPresented`
  kept counting frames that were never shown;
- the renderer could keep showing a picture from an earlier run, which looks like a PipeWire hang.

It was found only because the log happened to contain the negotiated size.

## Expected

A failure the user can see is **said to the user**, with the reason, and is in the log and in health.
Here: "Desktop capture failed: 5120x2520 is larger than PetPlay can show (limit …)".

Rules for this and similar code:

1. **No silent drop.** Code that rejects data or gives up says why: a reason, not a bare `false`,
   `null` or empty `catch`. Callers handle it.
2. **Every fixed limit reports when it is hit**, with the value and the limit. Better: size it from
   the data, or scale the picture down.
3. **Tell the user once, not per frame**: a toast on the first failure, another when it recovers.
4. **Counters and health tell the truth.** "Presented" means shown. Dropped frames are counted, with
   the last reason, so that a report answers the question by itself.
5. **Notice a stall end to end**: frames arrive but the renderer's upload count stands still. A still
   desktop sends no frames, so silence from the source alone is not an error.
6. **Stale is not shown as live.** When the picture stops for a known reason, the display says so.
7. **Limits have tests** just below and just above.

## Known places

Line numbers as of v0.0.86.

- [ ] `petplay/displayOverlayHost.ts:1652` still ignores what `writeFrame` returns, and the frame counts
      as presented.
- [ ] `classes/desktopFrameShm.ts:171` now logs a frame that is too large, once, but **only to the log**:
      no toast, nothing in health. When the memory cannot be mapped at all, it still says nothing.
- [ ] `classes/ScreenCapturer/frame_receiver_worker.ts:114` refuses a frame above 128 MiB with a log line
      and closes the connection. The capture is then restarted, and the reason never reaches
      `desktopSource` or the user.
- [ ] `submodules/screen-streamer/vendor/scap/src/capturer/engine/linux/mod.rs:333` drops invalid buffers
      with one line on stderr, while the capture stays "streaming".
- [ ] `classes/desktopTextureUploader.ts:175` creates the texture without checking the GPU's largest
      texture size or for GL errors.
- [ ] Look through the rest of PetPlay for the same pattern: ignored results, empty `catch`, fixed sizes.

## Notes / evidence

- Fixed in v0.0.86 (`ed9d7c3`): the limit is 128 MiB, and a starting overlay host clears the old
  picture. Test: `classes/desktopFrameShm.test.ts`.
- The same work turned up a second silent failure: a capture that was stopping also stopped the one
  replacing it, and the only trace was "receiving on a closed channel". Captures now have their own
  state, and end with their real reason.
