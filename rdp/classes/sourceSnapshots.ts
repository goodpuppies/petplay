/**
 * Small still pictures of windows and monitors, taken by the native `screenStreamer` actor: one
 * frame each, scaled down and written there as a PNG, with no stream left running.
 */
import { PostMan } from "../../submodules/stageforge/mod.ts";
import { ensureScreenStreamer } from "./screenStreamerActor.ts";

export type SnapshotTarget =
  | { kind: "window"; window: string }
  | { kind: "output"; output: string };
export type SnapshotRequest = {
  target: SnapshotTarget;
  /** The PNG file to write. */
  path: string;
  maxWidth: number;
  maxHeight: number;
};
export type SnapshotSize = { width: number; height: number };
export type SnapshotDone = { id?: string; error?: string } & Partial<SnapshotSize>;

/** The helper gives up on a frame after 1.2 s. */
const ANSWER_MS = 4_000;

const waiting = new Map<string, (done: SnapshotDone) => void>();

/** The helper's `SNAPSHOT_DONE`. */
export function snapshotDone(done: SnapshotDone | null): void {
  waiting.get(done?.id ?? "")?.(done!);
}

export async function takeSnapshot(request: SnapshotRequest): Promise<SnapshotSize> {
  const streamer = await ensureScreenStreamer();
  const id = crypto.randomUUID();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = new Promise<SnapshotDone>((resolve) => {
      waiting.set(id, resolve);
      timer = setTimeout(() => resolve({ error: `no answer in ${ANSWER_MS} ms` }), ANSWER_MS);
    });
    await PostMan.PostMessage({
      target: streamer,
      type: "SNAPSHOT",
      payload: { id, ...request },
    }, true);
    const { width, height, error } = await answer;
    if (error || !width || !height) throw new Error(error ?? "no picture");
    return { width, height };
  } finally {
    clearTimeout(timer);
    waiting.delete(id);
  }
}
