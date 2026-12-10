/**
 * The lab page's UI server (`protocol.ts`): serves the overlay at `/ui/overlay.js` and the UI at
 * `/ui/ws`, one headless tab worker (`tab.tsx`) per page. `deno task lab` runs it behind the
 * lab's origin at `/ui`, under `deno run --watch`: a save restarts it, and pages reconnect and
 * swap in the new overlay.
 *
 *   deno run -A labui/server.ts [--port 3994] [--hostname 127.0.0.1] [--origin https://host:port]
 *
 * `--origin` accepts WebSockets only from pages of that origin (the bridge does the same).
 */
import { fromFileUrl } from "@std/path";

const args: Record<string, string> = { port: "3994", hostname: "127.0.0.1", origin: "" };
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

function connect(req: Request): Response {
  if (args.origin && req.headers.get("origin") !== args.origin) {
    return new Response("origin not allowed", { status: 403 });
  }
  const { socket, response } = Deno.upgradeWebSocket(req);
  socket.binaryType = "arraybuffer";
  const worker = new Worker(new URL("./tab.tsx", import.meta.url), { type: "module" });
  const close = () => {
    worker.terminate();
    if (socket.readyState === WebSocket.OPEN) socket.close();
  };
  socket.onopen = () => socket.send(JSON.stringify({ build: overlay.build }));
  socket.onmessage = (event) => {
    if (typeof event.data !== "string" || event.data.length > MAX_MESSAGE) return;
    try {
      worker.postMessage(JSON.parse(event.data));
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
