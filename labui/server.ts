/**
 * The lab page's UI server (`protocol.ts`): serves the overlay at `/ui/overlay.js` and the UI at
 * `/ui/ws`, one headless tab worker (`tab.tsx`) per page. `deno task lab` runs it behind the
 * lab's origin at `/ui`, under `deno run --watch`: a save restarts it, and pages reconnect and
 * swap in the new overlay.
 *
 *   deno run -A labui/server.ts [--port 3994] [--hostname 127.0.0.1] [--origin https://host:port]
 *                               [--debug-port 3995]
 *
 * `--origin` accepts WebSockets only from pages of that origin (the bridge does the same).
 *
 * **Debug endpoint**, on `127.0.0.1:<debug-port>` only and never behind the lab's tailnet route,
 * for agents and developers to look inside connected pages (`deno task lab pages`, `lab eval`):
 * - `GET /pages`: each connected page's id, user agent and last {@link PageState};
 * - `POST /eval {code, page?, timeoutMs?}`: runs `code` (an async function body; see
 *   `pageEval` in `protocol.ts`) in every page, or the one with id `page`, and answers
 *   `[{page, ok, value}]`.
 */
import { fromFileUrl } from "@std/path";

const args: Record<string, string> = {
  port: "3994",
  hostname: "127.0.0.1",
  origin: "",
  "debug-port": "3995",
};
for (let i = 0; i < Deno.args.length; i++) {
  const [flag, inline] = Deno.args[i].split(/=(.*)/s, 2);
  const name = flag.replace(/^--/, "");
  if (!flag.startsWith("--") || !(name in args)) throw Error(`unknown argument ${Deno.args[i]}`);
  args[name] = inline ?? Deno.args[++i];
}

const ROOT = fromFileUrl(new URL("../", import.meta.url));
const OUT = `${ROOT}dist/labui/overlay.js`;
const MAX_MESSAGE = 64 * 1024;

async function buildOverlay(): Promise<{ code: Uint8Array<ArrayBuffer>; build: string }> {
  const { code, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["bundle", "--platform", "browser", "--minify", "-o", OUT, `${ROOT}labui/overlay.ts`],
    stdout: "null",
    stderr: "piped",
  }).output();
  if (code !== 0) throw new Error(`overlay build failed:\n${new TextDecoder().decode(stderr)}`);
  const bytes = await Deno.readFile(OUT);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return { code: bytes, build: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12) };
}

const overlay = await buildOverlay();

/** Connected pages, for the debug endpoint. */
type Page = {
  id: number;
  socket: WebSocket;
  userAgent: string;
  connectedAt: string;
  state: unknown;
  evals: Map<number, (result: { ok: boolean; value: string }) => void>;
};
const pages = new Map<number, Page>();
let nextPageId = 0;
let nextEvalId = 0;

function connect(req: Request): Response {
  if (args.origin && req.headers.get("origin") !== args.origin) {
    return new Response("origin not allowed", { status: 403 });
  }
  // Before the upgrade: it consumes the request.
  const userAgent = req.headers.get("user-agent") ?? "";
  const { socket, response } = Deno.upgradeWebSocket(req);
  socket.binaryType = "arraybuffer";
  const page: Page = {
    id: ++nextPageId,
    socket,
    userAgent,
    connectedAt: new Date().toISOString(),
    state: null,
    evals: new Map(),
  };
  pages.set(page.id, page);
  const worker = new Worker(new URL("./tab.tsx", import.meta.url), { type: "module" });
  const close = () => {
    pages.delete(page.id);
    for (const resolve of page.evals.values()) resolve({ ok: false, value: "page disconnected" });
    worker.terminate();
    if (socket.readyState === WebSocket.OPEN) socket.close();
  };
  socket.onopen = () => socket.send(JSON.stringify({ build: overlay.build }));
  socket.onmessage = (event) => {
    if (typeof event.data !== "string" || event.data.length > MAX_MESSAGE) return;
    try {
      const message = JSON.parse(event.data);
      if (message?.pageEvalResult) {
        const { id, ok, value } = message.pageEvalResult;
        page.evals.get(id)?.({ ok: ok === true, value: String(value) });
        page.evals.delete(id);
        return;
      }
      if (message?.page) page.state = message.page;
      worker.postMessage(message);
    } catch { /* Not JSON: ignored. */ }
  };
  socket.onclose = close;
  worker.onmessage = (event) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(event.data instanceof Uint8Array ? event.data : JSON.stringify(event.data));
  };
  worker.onerror = (event) => {
    console.error(`lab ui tab: ${event.message}`);
    event.preventDefault();
    close();
  };
  return response;
}

Deno.serve({
  hostname: args.hostname,
  port: Number(args.port),
  onListen: ({ hostname, port }) =>
    console.log(`LAB_UI_READY http://${hostname}:${port}/ui build=${overlay.build}`),
}, (req) => {
  const { pathname } = new URL(req.url);
  if (pathname === "/ui/ws") return connect(req);
  if (pathname === "/ui/overlay.js") {
    return new Response(overlay.code, {
      headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return new Response("not found", { status: 404 });
});

/** Runs `code` in one page and waits for its answer. */
function evalInPage(page: Page, code: string, timeoutMs: number) {
  const id = ++nextEvalId;
  return new Promise<{ page: number; ok: boolean; value: string }>((resolve) => {
    const timer = setTimeout(() => {
      page.evals.delete(id);
      resolve({ page: page.id, ok: false, value: `no answer in ${timeoutMs} ms` });
    }, timeoutMs);
    page.evals.set(id, (result) => {
      clearTimeout(timer);
      resolve({ page: page.id, ...result });
    });
    page.socket.send(JSON.stringify({ pageEval: { id, code } }));
  });
}

Deno.serve({
  hostname: "127.0.0.1",
  port: Number(args["debug-port"]),
  onListen: ({ port }) => console.log(`LAB_UI_DEBUG http://127.0.0.1:${port}/pages`),
}, async (req) => {
  const { pathname } = new URL(req.url);
  if (req.method === "GET" && pathname === "/pages") {
    return Response.json([...pages.values()].map(({ id, userAgent, connectedAt, state }) => ({
      id,
      userAgent,
      connectedAt,
      state,
    })));
  }
  if (req.method === "POST" && pathname === "/eval") {
    const body = await req.json().catch(() => null) as
      | { code?: unknown; page?: unknown; timeoutMs?: unknown }
      | null;
    if (typeof body?.code !== "string") return Response.json({ error: "code missing" }, { status: 400 });
    const targets = body.page == null
      ? [...pages.values()]
      : [pages.get(Number(body.page))].filter((p): p is Page => p != null);
    if (!targets.length) return Response.json({ error: "no such page connected" }, { status: 404 });
    const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : 5000;
    return Response.json(await Promise.all(targets.map((p) => evalInPage(p, body.code as string, timeoutMs))));
  }
  return new Response("not found", { status: 404 });
});
