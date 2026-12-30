/**
 * The user's own computers as display feeds, on a phone. A computer running
 * `petplay --remote-desktop` (`classes/remoteDesktop.ts`) finds this PetPlay over Tailscale and says
 * where it is (`announce`); this connects back to it and lists its screens next to the other feeds
 * a display can show, with the same `LIST`/`SHOW`/`RELEASE`/`INPUTTARGET` as `householdDesktops.ts`.
 *
 * The picture does not pass through here: the phone's page receives it from the computer itself, so
 * a shown screen's feed goes to the scene stream (`SETSTREAMFEEDS` in `petplay/webxr.ts`).
 */
import { type ActorId, actorState, PostMan } from "../submodules/stageforge/mod.ts";
import type { WorkspaceOutput } from "../classes/environment/workspaceDisplays.ts";
import type { DesktopDescription, FeedInfo, ScreenInfo } from "../rdp/desktopSource.ts";
import { ANNOUNCE_PATH, ANNOUNCE_PORT } from "../rdp/classes/remoteDesktopHost.ts";
import { RemoteDesktopConnection } from "../rdp/classes/remoteDesktopConnection.ts";
import { isOwnNetwork } from "../rdp/classes/trustedNetwork.ts";
import { registerRedactedValue } from "../classes/logRedaction.ts";

/** Shown screens are asked for again this often: an encoder that restarted has a new certificate. */
const REFRESH_MS = 5000;
/** A screen no display shows is stopped after this long, for a quick switch back. */
const RELEASE_GRACE_MS = 5000;
const MAX_COMPUTERS = 16;

type Screen = {
  /** The display output's id, and what the scene stream calls its feed. */
  id: string;
  index: number | null;
  title: string;
  info: ScreenInfo | null;
  holders: Set<string>;
  feed: FeedInfo | null;
  error: string | null;
  releaseAt: number | null;
  asking: boolean;
};
type Computer = {
  machine: string;
  connection: RemoteDesktopConnection;
  input: boolean;
  screens: Map<string, Screen>;
};

const state = actorState({ name: "remoteComputers", webxr: null as ActorId | null, listening: false });
const computers = new Map<string, Computer>();
const connecting = new Set<string>();
/** Displays that wait for their computer to come back: output id to display ids. */
const waiting = new Map<string, Set<string>>();
let server: Deno.HttpServer | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

const say = (error: unknown) => error instanceof Error ? error.message : String(error);

function screens(): Array<{ computer: Computer; screen: Screen }> {
  return [...computers.values()].flatMap((computer) =>
    [...computer.screens.values()].map((screen) => ({ computer, screen }))
  );
}
const find = (id: string) => screens().find(({ screen }) => screen.id === id);

function publishFeeds(): void {
  if (!state.webxr) return;
  const feeds = Object.fromEntries(
    screens().filter(({ screen }) => screen.feed).map(({ screen }) => [screen.id, screen.feed]),
  );
  PostMan.PostMessage({ target: state.webxr, type: "SETSTREAMFEEDS", payload: feeds });
}

function describe(computer: Computer, description: DesktopDescription): void {
  computer.input = description.input != null && description.wholeInput !== false;
  const offered: Array<ScreenInfo | null> = description.screens ?? [null];
  for (const info of offered) {
    const id = `computer:${computer.machine}${info ? `:${info.index}` : ""}`;
    const existing = computer.screens.get(id);
    if (existing) {
      existing.info = info;
      continue;
    }
    const holders = waiting.get(id) ?? new Set<string>();
    waiting.delete(id);
    computer.screens.set(id, {
      id,
      index: info?.index ?? null,
      // `DISPLAY2` is Windows' own number for the monitor, as its settings show it.
      title: info
        ? `Screen ${info.name.match(/^DISPLAY(\d+)$/)?.[1] ?? info.index + 1}`
        : "All screens",
      info,
      holders,
      feed: null,
      error: null,
      releaseAt: null,
      asking: false,
    });
  }
}

/** Brings a screen's feed in line with whether a display shows it. */
async function keep(computer: Computer, screen: Screen): Promise<void> {
  if (screen.asking) return;
  const which = screen.index == null ? null : { monitor: screen.index };
  screen.asking = true;
  try {
    if (screen.holders.size > 0) {
      screen.feed = await computer.connection.call<FeedInfo>("START", which);
      screen.error = null;
    } else if (screen.releaseAt != null && Date.now() >= screen.releaseAt) {
      screen.releaseAt = null;
      screen.feed = null;
      await computer.connection.call("STOP", which);
    }
  } catch (error) {
    screen.feed = null;
    screen.error = say(error);
  } finally {
    screen.asking = false;
  }
  publishFeeds();
}

async function connect(address: string, port: number): Promise<void> {
  const url = `ws://${address}:${port}`;
  if (connecting.has(url) || computers.size >= MAX_COMPUTERS) return;
  connecting.add(url);
  try {
    const connection = await RemoteDesktopConnection.open(url);
    const { machine } = connection.hello;
    registerRedactedValue(machine, "<machine>");
    if (computers.has(machine)) return connection.close();
    const computer: Computer = { machine, connection, input: false, screens: new Map() };
    computers.set(machine, computer);
    void connection.closed.then(() => {
      computers.delete(machine);
      for (const screen of computer.screens.values()) {
        if (screen.holders.size > 0) waiting.set(screen.id, screen.holders);
      }
      console.log(`[remote computers] ${machine} disconnected`);
      publishFeeds();
    });
    describe(computer, await connection.call<DesktopDescription>("DESCRIBE"));
    console.log(`[remote computers] ${machine} connected, ${computer.screens.size} screens`);
    for (const screen of computer.screens.values()) void keep(computer, screen);
  } catch (error) {
    console.warn(`[remote computers] could not connect: ${say(error)}`);
  } finally {
    connecting.delete(url);
  }
}

/** A computer says it is there: `POST {port}` from it. */
async function announced(
  request: Request,
  info: Deno.ServeHandlerInfo<Deno.NetAddr>,
): Promise<Response> {
  const address = info.remoteAddr.hostname;
  // As the computer does: no web pages, and nothing from the internet.
  if (request.headers.has("origin") || !isOwnNetwork(address)) {
    return new Response("Not allowed", { status: 403 });
  }
  if (request.method !== "POST" || new URL(request.url).pathname !== ANNOUNCE_PATH) {
    return new Response("Not found", { status: 404 });
  }
  const text = await request.text();
  const port = Number(text);
  if (text.length > 5 || !Number.isInteger(port) || port < 1 || port > 65535) {
    return new Response("Not a port", { status: 400 });
  }
  void connect(address, port);
  return new Response(null, { status: 204 });
}

function outputs(): WorkspaceOutput[] {
  return screens().map(({ computer, screen }) => ({
    id: screen.id,
    name: `${computer.machine} ${screen.title}`,
    title: screen.title,
    kind: "monitor" as const,
    priority: -1,
    logicalX: 0,
    logicalY: 0,
    logicalWidth: screen.info?.width || 1920,
    logicalHeight: screen.info?.height || 1080,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    household: {
      desktop: screen.id,
      provider: state.id,
      machine: computer.machine,
      ...(computer.input ? { control: state.id } : {}),
    },
    ...(screen.feed ? { overlayHostActor: state.id } : {}),
    ...(screen.feed && computer.input ? { inputActor: state.id } : { input: "none" as const }),
    ...(screen.error ? { error: screen.error } : {}),
  }));
}

new PostMan(
  state,
  {
    __INIT__: () => {},
    __HEALTH__: () => ({
      ...state,
      computers: [...computers.values()].map((c) => ({
        machine: c.machine,
        screens: [...c.screens.values()].map((s) => ({
          id: s.id,
          shown: s.holders.size,
          running: s.feed != null,
          error: s.error,
        })),
      })),
    }),
    SETUP: (payload: { webxr: ActorId; port?: number }) => {
      state.webxr = payload.webxr;
      if (server) return true;
      try {
        server = Deno.serve({
          hostname: "0.0.0.0",
          port: payload.port ?? ANNOUNCE_PORT,
          onListen: () => {},
        }, announced);
        state.listening = true;
      } catch (error) {
        console.warn(`[remote computers] cannot be found by computers: ${say(error)}`);
      }
      timer ??= setInterval(() => {
        for (const { computer, screen } of screens()) void keep(computer, screen);
      }, REFRESH_MS);
      return state.listening;
    },
    LIST: () => outputs(),
    SHOW: (payload: { desktop: string; display: string }) => {
      const found = find(payload?.desktop);
      if (!found) return false;
      found.screen.holders.add(String(payload.display));
      found.screen.releaseAt = null;
      void keep(found.computer, found.screen);
      return true;
    },
    RELEASE: (payload: { desktop: string; display: string }) => {
      const display = String(payload?.display);
      waiting.get(payload?.desktop)?.delete(display);
      const screen = find(payload?.desktop)?.screen;
      if (!screen) return false;
      screen.holders.delete(display);
      if (screen.holders.size === 0) screen.releaseAt = Date.now() + RELEASE_GRACE_MS;
      return true;
    },
    /** Input for every computer comes here; the "proof" says which screen it is for. */
    INPUTTARGET: (payload: { desktop: string }) => {
      const found = find(payload?.desktop);
      if (!found?.computer.input) return null;
      const region = found.screen.info?.region;
      return { actor: state.id, proof: found.screen.id, ...(region ? { region } : {}) };
    },
    GUARDED: (request: { proof: string; type: string; payload?: unknown }) => {
      const found = find(request?.proof);
      if (!found || request.type !== "INPUT") return false;
      found.computer.connection.send("INPUT", request.payload);
      return true;
    },
    // What displays tell a SteamVR overlay that shows their picture; here the page draws it.
    SYNCVIRTUALDISPLAY: () => {},
    SYNCDISPLAYPOSE: () => {},
    REMOVEVIRTUALDISPLAY: () => {},
    __SHUTDOWN__: async () => {
      if (timer) clearInterval(timer);
      timer = null;
      for (const { connection } of computers.values()) connection.close();
      await server?.shutdown();
      server = null;
    },
  } as const,
);
