/**
 * This computer's side of a remote desktop: one WebSocket per viewer, on `REMOTE_DESKTOP_PORT`.
 *
 * A viewer sends `{id, type, payload}` and gets `{id, result}` or `{id, error}`; without an `id`
 * there is no reply (input). The requests are the ones desktopSource and desktopInput take, and
 * only those in `REQUESTS`. Video and sound do not go through here: `START` and `AUDIO` return the
 * feed the viewer connects to by itself.
 *
 * What a viewer started ends with its connection: the capture stops once nobody watches, and keys
 * it held are released. A viewer that vanishes is noticed after `IDLE_SECONDS`.
 *
 * Trust is the network's (`trustedNetwork.ts`). Web pages are refused, whatever computer they are
 * open on: any site can open a WebSocket to a local address, and a browser says so with `Origin`.
 */
export const REMOTE_DESKTOP_PORT = 4559;
export const REMOTE_DESKTOP_PATH = "/petplay";
/** Where a PetPlay that shows other computers' screens hears that one is there. */
export const ANNOUNCE_PORT = 4558;
export const ANNOUNCE_PATH = "/petplay/computer";
const IDLE_SECONDS = 10;
const MAX_MESSAGE = 256 * 1024;

export type HostHello = { machine: string; version: string };
type Target = "source" | "input";
type Call = (target: Target, type: string, payload: unknown) => Promise<unknown>;

const PASSED_ON: Record<string, Target> = {
  DESCRIBE: "source",
  LAYOUT: "source",
  LISTWINDOWS: "source",
  FOCUSWINDOW: "source",
  RESIZEWINDOW: "source",
  WEBRTC_OFFER: "source",
};
const INPUT = new Set(["INPUT", "INPUTS", "RELEASEALL"]);

type Which = { monitor?: number; window?: string };

/** What to show, without anything else a viewer sends (where to serve is the host's business). */
function whichOf(payload: unknown): Which {
  const { monitor, window } = (payload ?? {}) as Which;
  if (typeof window === "string" && window) return { window };
  return Number.isInteger(monitor) ? { monitor } : {};
}

export class RemoteDesktopHost {
  /** Each viewer and its address. */
  #viewers = new Map<Viewer, string>();

  constructor(
    private readonly options: {
      hello: HostHello;
      call: Call;
      trusted: (remote: string) => Promise<boolean>;
      log?: (text: string) => void;
    },
  ) {}

  get viewers(): number {
    return this.#viewers.size;
  }

  watchedFrom(address: string): boolean {
    return [...this.#viewers.values()].includes(address);
  }

  handle = async (request: Request, info: { remoteAddr: Deno.Addr }): Promise<Response> => {
    const remote = info.remoteAddr.transport === "tcp" ? info.remoteAddr.hostname : "";
    const refuse = (why: string) => {
      this.options.log?.(`refused ${remote}: ${why}`);
      return new Response(why, { status: 403 });
    };
    if (request.headers.has("origin")) return refuse("web pages cannot connect");
    if (!await this.options.trusted(remote)) return refuse("not one of this user's devices");
    if (new URL(request.url).pathname !== REMOTE_DESKTOP_PATH) {
      return new Response("Not found", { status: 404 });
    }
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(this.options.hello);
    }
    const { socket, response } = Deno.upgradeWebSocket(request, { idleTimeout: IDLE_SECONDS });
    const viewer = new Viewer(this.options.call, (text) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(text);
    });
    socket.onopen = () => {
      this.#viewers.set(viewer, remote);
      this.options.log?.(`${remote} connected`);
      socket.send(JSON.stringify({ hello: this.options.hello }));
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string" || event.data.length > MAX_MESSAGE) {
        socket.close(1009, "message too big");
      } else void viewer.receive(event.data);
    };
    socket.onclose = () => {
      if (this.#viewers.delete(viewer)) this.options.log?.(`${remote} disconnected`);
      void this.#leave(viewer);
    };
    return response;
  };

  async #leave(viewer: Viewer): Promise<void> {
    await viewer.leave();
    if (viewer.listening && ![...this.#viewers.keys()].some((v) => v.listening)) {
      await this.options.call("source", "STOPAUDIO", null).catch(() => {});
    }
  }
}

/** One connection: what it asked for, so that it can be ended. */
class Viewer {
  #id = crypto.randomUUID();
  #leases = new Set<string>();
  #gone = false;
  #typed = false;
  listening = false;

  constructor(private readonly call: Call, private readonly send: (text: string) => void) {}

  async receive(text: string): Promise<void> {
    let message: { id?: unknown; type?: unknown; payload?: unknown } | null;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    const id = message?.id;
    const reply = (body: object) => {
      if (id !== undefined) this.send(JSON.stringify({ id, ...body }));
    };
    try {
      reply({ result: await this.#run(String(message?.type), message?.payload ?? null) ?? null });
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  async #run(type: string, payload: unknown): Promise<unknown> {
    if (INPUT.has(type)) {
      this.#typed = true;
      return await this.call("input", type, payload);
    }
    if (Object.hasOwn(PASSED_ON, type)) return await this.call(PASSED_ON[type], type, payload);
    const which = whichOf(payload);
    const lease = `${this.#id}:${JSON.stringify(which)}`;
    switch (type) {
      case "START": {
        this.#leases.add(lease);
        const feed = await this.call("source", "ACQUIRE_INSTANCE_FEED", { lease, request: which });
        // Starting can wait for someone to allow the capture, and the viewer may be gone by now.
        if (this.#gone || !this.#leases.has(lease)) await this.#release(lease);
        return feed;
      }
      case "STOP":
        await this.#release(lease);
        return true;
      case "AUDIO":
        this.listening = true;
        return await this.call("source", "AUDIO", null);
      default:
        throw new Error(`Unknown request: ${type}`);
    }
  }

  async #release(lease: string): Promise<void> {
    this.#leases.delete(lease);
    await this.call("source", "RELEASE_INSTANCE_FEED", { lease }).catch(() => {});
  }

  async leave(): Promise<void> {
    this.#gone = true;
    if (this.#typed) await this.call("input", "RELEASEALL", null).catch(() => {});
    await Promise.all([...this.#leases].map((lease) => this.#release(lease)));
  }
}
