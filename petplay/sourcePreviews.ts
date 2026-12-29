/**
 * The pictures on the display source picker's cards: the last one of each window or monitor, as
 * PNG files only this user can read, in memory where the system has a place for that.
 */
export type SourcePreview = { path: string; width: number; height: number };

/** A picture younger than this is shown again rather than taken again. */
const FRESH_MS = 10_000;

export class SourcePreviews<T> {
  #dir: string | null = null;
  #count = 0;
  #last = new Map<string, { preview: SourcePreview | null; at: number }>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly take: (target: T, path: string) => Promise<{ width: number; height: number }>,
    private readonly now: () => number = Date.now,
  ) {}

  /** The last picture of `id`, however old, to show until a new one is there. */
  last(id: string): SourcePreview | null {
    return this.#last.get(id)?.preview ?? null;
  }

  /** A fresh picture of `id`, or null when there is none to take. One is taken at a time. */
  get(id: string, target: T): Promise<SourcePreview | null> {
    const next = this.#queue.then(() => this.#get(id, target));
    this.#queue = next.catch(() => {});
    return next;
  }

  async #get(id: string, target: T): Promise<SourcePreview | null> {
    const last = this.#last.get(id);
    if (last && this.now() - last.at < FRESH_MS) return last.preview;
    this.#dir ??= await Deno.makeTempDir({ dir: memoryDir(), prefix: "petplay-previews-" });
    // Renderers keep a picture by its path, so a new picture needs a new one.
    const path = `${this.#dir}/${++this.#count}.png`;
    const preview = await this.take(target, path).then(
      (size) => ({ path, ...size }),
      () => null,
    );
    this.#last.set(id, { preview, at: this.now() });
    if (last?.preview) await Deno.remove(last.preview.path).catch(() => {});
    return preview;
  }

  /** Forgets sources that are gone. */
  async keepOnly(ids: (id: string) => boolean): Promise<void> {
    for (const [id, { preview }] of this.#last) {
      if (ids(id)) continue;
      this.#last.delete(id);
      if (preview) await Deno.remove(preview.path).catch(() => {});
    }
  }

  async clear(): Promise<void> {
    this.#last.clear();
    const dir = this.#dir;
    this.#dir = null;
    if (dir) await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

function memoryDir(): string | undefined {
  const dir = Deno.build.os === "linux" ? Deno.env.get("XDG_RUNTIME_DIR") : undefined;
  try {
    return dir && Deno.statSync(dir).isDirectory ? dir : undefined;
  } catch {
    return undefined;
  }
}
