/**
 * Films a window: reads its framebuffer at a steady rate and has `ffmpeg` encode it. Used by the
 * desktop view for scene videos (`petplay/recording.ts`). As with `screenCapture.ts`, the read has
 * to happen inside the render loop, after drawing and before the buffers are swapped.
 */
import { readFramebuffer } from "./screenCapture.ts";
import { recordingNow } from "./audioRecording.ts";

export type ScreenVideoOptions = {
  path: string;
  fps: number;
  /** What is behind the scene: `#rrggbb`, or an image or video file. */
  background: string;
  /**
   * The background is a colour and drawn already. Encoding then takes a fraction of the time, so
   * fewer frames are missed; the file is large and meant to be encoded again.
   */
  opaque?: boolean;
};

/** Frames waiting for ffmpeg before the render loop waits for it too. */
const MAX_QUEUED = 8;
// GL's first row is the bottom one.
const OPAQUE_ARGS = [
  ...["-vf", "vflip,format=yuv420p"],
  ...["-c:v", "libx264", "-preset", "ultrafast", "-crf", "8"],
];

export class ScreenVideo {
  /** When the first frame was taken, in the clock of `recordingNow`. */
  startedAt: number | null = null;
  frames = 0;
  /** Frames shown twice because the next one was not ready. */
  repeated = 0;
  private readonly child: Deno.ChildProcess;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly stderr: Promise<string>;
  private readonly spare: Uint8Array<ArrayBuffer>[] = [];
  private queued = 0;
  private error: unknown = null;

  constructor(
    private readonly options: ScreenVideoOptions,
    private readonly width: number,
    private readonly height: number,
  ) {
    const { path, fps, background, opaque } = options;
    const size = `${width}x${height}`;
    const color = /^#([0-9a-f]{6})$/i.exec(background)?.[1];
    const still = /\.(png|jpe?g|webp|bmp)$/i.test(background);
    const behind = color
      ? ["-f", "lavfi", "-i", `color=0x${color}:s=${size}:r=${fps}`]
      : [...(still ? [] : ["-stream_loop", "-1"]), "-i", background];
    this.child = new Deno.Command("ffmpeg", {
      args: [
        ...["-v", "error", "-y"],
        ...["-f", "rawvideo", "-pix_fmt", "rgba", "-s", size, "-r", String(fps), "-i", "pipe:0"],
        ...(opaque ? OPAQUE_ARGS : [
          ...behind,
          "-filter_complex",
          // GL's first row is the bottom one, and its colours are premultiplied.
          `[0]vflip[scene];[1]scale=${size}:force_original_aspect_ratio=increase,crop=${width}:${height},` +
          // A picture is scaled once and then repeated.
          `${still ? `loop=-1:1:0,setpts=N/${fps}/TB,` : ""}fps=${fps},setsar=1,format=yuv420p[behind];[behind][scene]overlay=alpha=premultiplied:shortest=1,format=yuv420p`,
          ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "16"],
        ]),
        path,
      ],
      stdin: "piped",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    this.writer = this.child.stdin.getWriter();
    this.stderr = new Response(this.child.stderr).text();
  }

  /** Whether it is time for another frame. */
  due(): boolean {
    return this.startedAt === null || recordingNow() >= this.timeOf(this.frames);
  }

  /** When the next frame is, in the clock of `recordingNow`; now for the first. */
  nextFrameAt(): number {
    return this.startedAt === null ? recordingNow() : this.timeOf(this.frames);
  }

  private timeOf(frame: number): number {
    return this.startedAt! + frame * 1000 / this.options.fps;
  }

  /** Takes what has just been drawn, more than once if it is late, so the video keeps time. */
  take(): void {
    this.startedAt ??= recordingNow();
    const pixels = this.spare.pop() ?? new Uint8Array(this.width * this.height * 4);
    readFramebuffer(pixels, this.width, this.height);
    let copies = 0;
    let written: Promise<void> = Promise.resolve();
    while (this.due()) {
      written = this.writer.write(pixels);
      this.frames++;
      copies++;
    }
    this.repeated += Math.max(0, copies - 1);
    this.queued++;
    written.catch((error) => this.error ??= error).finally(() => {
      this.queued--;
      this.spare.push(pixels);
    });
  }

  /** Waits while ffmpeg is behind. */
  async keepUp(): Promise<void> {
    if (this.queued > MAX_QUEUED) await this.writer.ready;
    while (this.queued > MAX_QUEUED && !this.error) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    if (this.error) throw new Error(`ffmpeg stopped: ${(await this.stderr).trim() || this.error}`);
  }

  async finish(): Promise<void> {
    await this.writer.close().catch(() => {});
    const { success } = await this.child.status;
    if (!success) throw new Error(`ffmpeg failed: ${(await this.stderr).trim()}`);
  }
}
