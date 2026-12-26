/**
 * Reads what is appended to a file. PetPlay's structured log (`logs/current.jsonl`) is the one
 * place every actor and child process writes to, so following it is how the mod hears them all.
 */
const CHUNK = 64 * 1024;
/** Falling further behind than this skips ahead: old messages are of no use on a HUD. */
const MAX_BEHIND = 1024 * 1024;

export class LogTail {
  private offset: number | null = null;
  private rest = "";
  private decoder = new TextDecoder();
  private readonly buffer = new Uint8Array(CHUNK);

  constructor(private readonly path: string) {}

  /** The whole lines added since the last call; the first call only finds the end of the file. */
  read(): string[] {
    let file: Deno.FsFile;
    try {
      file = Deno.openSync(this.path, { read: true });
    } catch {
      // Not written yet: everything in it will be new.
      this.offset ??= 0;
      return [];
    }
    try {
      const { size } = file.statSync();
      if (this.offset == null || size < this.offset) {
        this.skipTo(this.offset == null ? size : 0);
      }
      if (size - this.offset! > MAX_BEHIND) this.skipTo(size);
      if (size === this.offset) return [];
      file.seekSync(this.offset!, Deno.SeekMode.Start);
      let text = this.rest;
      for (let read = file.readSync(this.buffer); read; read = file.readSync(this.buffer)) {
        this.offset! += read;
        text += this.decoder.decode(this.buffer.subarray(0, read), { stream: true });
      }
      const lines = text.split("\n");
      this.rest = lines.pop()!;
      return lines.filter((line) => line !== "");
    } finally {
      file.close();
    }
  }

  private skipTo(offset: number): void {
    this.offset = offset;
    this.rest = "";
    this.decoder = new TextDecoder();
  }
}
