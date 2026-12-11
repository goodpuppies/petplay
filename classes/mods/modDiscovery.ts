/**
 * Loopback mDNS discovery for companion-app mods (`markdown/petplay-modloader/README.md`).
 *
 * Browses `_petplay-mod._tcp.local` on 127.0.0.1. Each advertised service supplies:
 *   - `port`: a local TCP port on 127.0.0.1 for liveness (and whatever protocol the mod uses)
 *   - `TXT path=/abs/path/to/mod.json` (or the mod folder)
 *
 * PetPlay keeps a TCP connection open to `127.0.0.1:<port>` and unloads the mod as soon as that
 * connection drops (or an mDNS goodbye arrives), so a crashed companion app never leaves a stale
 * mod loaded for an hour.
 */
import { type BrowseEvent, Mdns } from "../oscQuery/mdns.ts";

export const PETPLAY_MOD_SERVICE_TYPE = "_petplay-mod._tcp.local";
const BROWSE_REFRESH_MS = 5_000;
const LOOPBACK = "127.0.0.1";

export type DiscoveredMod = {
  /** Unique service key (`fullName`). */
  key: string;
  /** mDNS instance name. */
  instance: string;
  /** Path from the TXT `path=...` entry (mod folder or `mod.json`). */
  path: string;
  /** Loopback TCP port advertised by the companion app. */
  port: number;
};

export type ModDiscoveryOptions = {
  onAdd: (mod: DiscoveredMod) => void | Promise<void>;
  onRemove: (key: string) => void | Promise<void>;
  log?: (message: string) => void;
};

type ActiveEntry = {
  mod: DiscoveredMod;
  conn: Deno.TcpConn | null;
  closed: boolean;
};

/** Extract `path` from DNS-SD TXT entries (`path=/abs/path/to/mod.json`). */
export function parseModTxtPath(txt: readonly string[]): string | null {
  for (const entry of txt) {
    if (entry.startsWith("path=")) {
      const value = entry.slice("path=".length).trim();
      if (value.length > 0) return value;
    }
  }
  return null;
}

export class ModDiscovery {
  private mdns: Mdns | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private readonly active = new Map<string, ActiveEntry>();
  private stopped = true;

  constructor(private readonly options: ModDiscoveryOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const mdns = new Mdns(this.options.log);
    this.mdns = mdns;
    mdns.start();
    mdns.browse(PETPLAY_MOD_SERVICE_TYPE, (event) => this.handleEvent(event));
    this.refreshTimer = setInterval(() => {
      if (!this.stopped) void this.mdns?.query(PETPLAY_MOD_SERVICE_TYPE);
    }, BROWSE_REFRESH_MS);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.refreshTimer != null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    for (const [key, entry] of [...this.active]) {
      this.active.delete(key);
      entry.closed = true;
      try {
        entry.conn?.close();
      } catch {
        // already closed
      }
    }
    await this.mdns?.stop();
    this.mdns = null;
  }

  list(): DiscoveredMod[] {
    return [...this.active.values()].map((e) => e.mod);
  }

  private handleEvent(event: BrowseEvent): void {
    if (this.stopped) return;
    const { service } = event;
    const key = service.fullName;

    if (event.kind === "removed") {
      this.drop(key);
      return;
    }

    // Security: loopback only. Ignore LAN advertisements.
    if (!service.addresses.includes(LOOPBACK)) return;
    if (!Number.isInteger(service.port) || service.port <= 0) return;

    const path = parseModTxtPath(service.txt);
    if (!path) return;

    const existing = this.active.get(key);
    if (existing && existing.mod.path === path && existing.mod.port === service.port) {
      return; // already tracking this exact service
    }
    if (existing) this.drop(key);

    const mod: DiscoveredMod = { key, instance: service.instance, path, port: service.port };
    const entry: ActiveEntry = { mod, conn: null, closed: false };
    this.active.set(key, entry);
    void this.connectLiveness(entry);
  }

  private async connectLiveness(entry: ActiveEntry): Promise<void> {
    let conn: Deno.TcpConn;
    try {
      conn = await Deno.connect({ hostname: LOOPBACK, port: entry.mod.port });
    } catch (error) {
      if (!entry.closed) {
        this.active.delete(entry.mod.key);
        this.options.log?.(
          `mDNS mod "${entry.mod.instance}" (${LOOPBACK}:${entry.mod.port}) unreachable: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return;
    }

    if (entry.closed || this.stopped) {
      try {
        conn.close();
      } catch {
        // ignore
      }
      return;
    }

    entry.conn = conn;
    this.options.log?.(
      `discovered mod "${entry.mod.instance}" at ${entry.mod.path} (port ${entry.mod.port})`,
    );
    try {
      await this.options.onAdd(entry.mod);
    } catch (error) {
      this.options.log?.(
        `discovered mod "${entry.mod.instance}" failed to load: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.drop(entry.mod.key);
      return;
    }

    // Hold the TCP connection open: EOF or error signals the companion app exited.
    const buf = new Uint8Array(64);
    try {
      while (!entry.closed && !this.stopped) {
        const n = await conn.read(buf);
        if (n === null) break;
      }
    } catch {
      // connection reset / closed
    } finally {
      if (!entry.closed) {
        this.options.log?.(`discovered mod "${entry.mod.instance}" disconnected`);
        this.drop(entry.mod.key);
      }
    }
  }

  private drop(key: string): void {
    const entry = this.active.get(key);
    if (!entry) return;
    this.active.delete(key);
    entry.closed = true;
    try {
      entry.conn?.close();
    } catch {
      // ignore
    }
    void this.options.onRemove(key);
  }
}
