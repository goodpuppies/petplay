/**
 * Films a running PetPlay with its sound: `client record`, and `deno task playtest <name> --video`.
 *
 * A hidden desktop view (`desktopView.ts`) draws the scene from the headset's place and films it over
 * a background, `webxr` notes the sounds it plays (`audioRecording.ts`), and ffmpeg puts the two
 * together. Nothing of the desktop, other windows or other programs' sound can get in.
 */
import { dirname } from "@std/path";
import { wait } from "../classes/utils.ts";

export type RecordingOptions = {
  /** An `.mp4` to write. */
  path: string;
  width?: number;
  height?: number;
  fps?: number;
  /** Vertical field of view in degrees. */
  fov?: number;
  /** Where the camera points from the headset's forward: degrees right and up. */
  look?: readonly [right: number, up: number];
  /** What is behind the scene: `#rrggbb`, or an image or video file. */
  background?: string;
  /**
   * Films a scene that is set up first, from a camera of its own (`utils/look/film.ts`). Called once
   * the view that films it is there; filming begins when it is done.
   */
  prepare?: (view: string) => Promise<void>;
};

export type RecordingStatus = {
  startedAt: number | null;
  frames: number;
  repeated: number;
  error: string | null;
};

type Send = <T>(target: string, type: string, payload?: unknown, timeoutMs?: number) => Promise<T>;
type ViewStatus = {
  actorId?: string | null;
  details?: { running?: boolean; lastError?: string | null; recording?: RecordingStatus | null } | null;
};

const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 60_000;

export const RECORDING_DEFAULTS = {
  width: 1280,
  height: 720,
  fps: 60,
  fov: 60,
  look: [0, 0] as const,
  background: "#7895b9",
};

/** The options from flags like `--fov=60`, for the commands that record. */
export function recordingFlags(args: readonly string[]): Omit<RecordingOptions, "path"> {
  const flag = (name: string) =>
    args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const numbers = (name: string, count: number) => {
    const values = flag(name)?.split(/[x,]/).map(Number);
    if (values && (values.length !== count || !values.every(Number.isFinite))) {
      throw new Error(`bad --${name}`);
    }
    return values;
  };
  const [width, height] = numbers("size", 2) ?? [RECORDING_DEFAULTS.width, RECORDING_DEFAULTS.height];
  const [right, up] = numbers("look", 2) ?? RECORDING_DEFAULTS.look;
  return {
    width,
    height,
    look: [right!, up!],
    fps: numbers("fps", 1)?.[0] ?? RECORDING_DEFAULTS.fps,
    fov: numbers("fov", 1)?.[0] ?? RECORDING_DEFAULTS.fov,
    background: flag("background") ?? RECORDING_DEFAULTS.background,
  };
}

/** Says so if the video is not smooth: the machine was too slow for its size and rate. */
export function smoothnessWarning(video: { seconds: number; repeated: number }, fps = RECORDING_DEFAULTS.fps): string | null {
  const share = video.repeated / Math.max(1, video.seconds * fps);
  return share < 0.03
    ? null
    : `${Math.round(share * 100)}% of the frames were missed; try a smaller --size or --fps`;
}

/** Starts filming; resolves once the first frame is taken. `stop` finishes the file. */
export async function startRecording(
  send: Send,
  options: RecordingOptions,
): Promise<{ stop: () => Promise<{ path: string; seconds: number; repeated: number }> }> {
  const { path, width, height, fps, fov, look, background, prepare } = { ...RECORDING_DEFAULTS, ...options };
  const before = await send<ViewStatus>("main", "DESKTOPVIEWSTATUS");
  if (before?.details?.running) {
    throw new Error("the desktop view is open; close it first (`client desktop --stop`)");
  }
  await Deno.mkdir(dirname(path), { recursive: true });
  const video = `${path}.video.mp4`;
  const audio = `${path}.audio.wav`;
  const clean = () => Promise.allSettled([video, audio].map((file) => Deno.remove(file)));
  const status = async (): Promise<RecordingStatus> => {
    const { details } = await send<ViewStatus>("main", "DESKTOPVIEWSTATUS");
    const error = details?.recording?.error ?? details?.lastError;
    if (error) throw new Error(`recording failed: ${error}`);
    return details?.recording ?? { startedAt: null, frames: 0, repeated: 0, error: null };
  };

  await send("webxr", "RECORDAUDIO", { on: true });
  try {
    // yuv420p needs even sizes.
    await send("main", "STARTDESKTOPVIEW", {
      hidden: true,
      width: width & ~1,
      height: height & ~1,
      record: {
        ...{ path: video, fps, background, fovYDeg: fov, look },
        ...{ staged: prepare != null, opaque: prepare != null },
      },
    }, START_TIMEOUT_MS);
    if (prepare) {
      const { actorId } = await send<ViewStatus>("main", "DESKTOPVIEWSTATUS");
      if (!actorId) throw new Error("the view that films did not start");
      await prepare(actorId);
      await send(actorId, "FILMCUE");
    }
    const deadline = Date.now() + START_TIMEOUT_MS;
    while ((await status()).startedAt === null) {
      if (Date.now() > deadline) throw new Error("recording did not start: the scene sent no frames");
      await wait(50);
    }
  } catch (error) {
    await send("webxr", "RECORDAUDIO", { on: false }).catch(() => {});
    await send("main", "STOPDESKTOPVIEW").catch(() => {});
    await clean();
    throw error;
  }

  return {
    stop: async () => {
      try {
        const { startedAt, frames, repeated } = await status().finally(async () => {
          await send("main", "STOPDESKTOPVIEW", null, STOP_TIMEOUT_MS);
        });
        const seconds = frames / fps;
        // A little longer than the video, which `-shortest` cuts it to.
        await send("webxr", "RECORDAUDIO", { on: false, path: audio, startedAt, seconds: seconds + 2 });
        const { success, stderr } = await new Deno.Command("ffmpeg", {
          args: [
            ...["-v", "error", "-y", "-i", video, "-i", audio, "-map", "0:v", "-map", "1:a"],
            // What a staged video is filmed as is quick to write, and large.
            ...(prepare
              ? ["-c:v", "libx264", "-preset", "slow", "-crf", "17", "-pix_fmt", "yuv420p"]
              : ["-c:v", "copy"]),
            ...["-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart"],
            path,
          ],
        }).output();
        if (!success) throw new Error(`ffmpeg failed: ${new TextDecoder().decode(stderr).trim()}`);
        return { path, seconds, repeated };
      } finally {
        await send("webxr", "RECORDAUDIO", { on: false }).catch(() => {});
        await clean();
      }
    },
  };
}
