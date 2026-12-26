/** Coordinate instance subscribers with existing feed users without stopping another user's encoder. */
type Entry<R> = { request: R; legacy: boolean; holders: Set<string>; queue: Promise<unknown> };
export class FeedLeases<R, F> {
  private entries = new Map<string, Entry<R>>();
  private leases = new Map<string, string>();
  constructor(
    private readonly key: (request: R) => string,
    private readonly start: (request: R) => Promise<F>,
    private readonly stop: (request: R) => Promise<unknown>,
  ) {}
  private entry(request: R): Entry<R> {
    const key = this.key(request);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { request, legacy: false, holders: new Set(), queue: Promise.resolve() };
      this.entries.set(key, entry);
    }
    return entry;
  }
  private enqueue<T>(entry: Entry<R>, action: () => Promise<T>): Promise<T> {
    const result = entry.queue.catch(() => {}).then(action);
    entry.queue = result;
    return result;
  }
  legacyStart(request: R): Promise<F> {
    const entry = this.entry(request);
    entry.legacy = true;
    return this.enqueue(entry, () => this.start(request));
  }
  retainLegacy(request: R): void {
    this.entry(request).legacy = true;
  }
  async legacyStop(request: R, all = false): Promise<void> {
    const entries = all
      ? [...this.entries.values()].filter((e) => !this.key(e.request).startsWith("window:"))
      : [this.entry(request)];
    await Promise.all(entries.map((entry) => {
      entry.legacy = false;
      return this.enqueue(entry, async () => {
        if (!entry.legacy && !entry.holders.size) await this.stop(entry.request);
      });
    }));
  }
  async acquire(lease: string, request: R): Promise<F> {
    const key = this.key(request);
    if (this.leases.has(lease) && this.leases.get(lease) !== key) {
      throw new Error("Lease already refers to another feed");
    }
    const entry = this.entry(request);
    this.leases.set(lease, key);
    entry.holders.add(lease);
    try {
      return await this.enqueue(entry, () => this.start(request));
    } catch (error) {
      await this.release(lease);
      throw error;
    }
  }
  /**
   * Stops every encoder whoever uses it: their share codes stop working, for someone who may no
   * longer watch. Everyone else asks again and gets new ones.
   */
  async revokeAll(): Promise<void> {
    this.leases.clear();
    await Promise.all([...this.entries.values()].map((entry) => {
      const used = entry.legacy || entry.holders.size > 0;
      entry.legacy = false;
      entry.holders.clear();
      return used ? this.enqueue(entry, () => this.stop(entry.request)) : undefined;
    }));
  }
  async release(lease: string): Promise<void> {
    const key = this.leases.get(lease);
    if (!key) return;
    this.leases.delete(lease);
    const entry = this.entries.get(key)!;
    entry.holders.delete(lease);
    await this.enqueue(entry, async () => {
      if (!entry.legacy && !entry.holders.size) await this.stop(entry.request);
    });
  }
}
