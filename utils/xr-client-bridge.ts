/**
 * Loopback WebSocket bridge from the media viewer's WebXR mode to the synthetic OpenVR driver.
 *
 *   deno task xrclient [--port 3992] [--origin http://127.0.0.1:4471] [--driver-socket PATH]
 *
 * The viewer connects with `?xr=ws://127.0.0.1:3992/xr`. One client at a time: a new one takes
 * over (the old one is closed with 4001); disconnecting returns the head and controllers to the
 * driver's defaults. The hello carries each controller's tip transform (`aim`), so a 2D client
 * can aim the tip rather than the raw pose. See markdown/webxr-client.md, markdown/lab/README.md.
 *
 * Keyboard: while a PetPlay display has the keyboard (clicked or scrolled last; PetPlay's
 * `KEYBOARDFOCUS`), the page sends its keys here and they are typed into that display's desktop
 * (`DESKTOPKEYS`), through PetPlay's agent REPL.
 */
import { PostalService } from "../submodules/stageforge/mod.ts";
import { attachOpenVrDriverProxy } from "../classes/petplayOpenVrDriverProxy.ts";
import {
  parseXrMessage,
  suggestProfile,
  XrDriverWriter,
  type XrEyesRequest,
} from "../classes/xrClientBridge.ts";
import { OpenVrControllerAim } from "../classes/openVrControllerAim.ts";
import { sendOsc } from "./vrlab/vrchat.ts";
import { message as petplayMessage } from "./vrlab/petplay.ts";
import { scanCode } from "../rdp/classes/scanCodes.ts";

/** Keys go to PetPlay one request after another, so a release never overtakes its press. */
let keyQueue: Promise<unknown> = Promise.resolve();
let mouseQueue: Promise<unknown> = Promise.resolve();
function sendDesktopKey(code: string, down: boolean): void {
  const scan = scanCode(code);
  if (scan == null) return;
  keyQueue = keyQueue.then(() =>
    petplayMessage("webxr", "DESKTOPKEYS", { events: [{ t: "key", scan, down }] })
  ).catch((error) => console.error("XR_BRIDGE_KEY_FAILED", String(error).slice(0, 200)));
}

const args: Record<string, string | undefined> = {
  port: "3992",
  origin: "http://127.0.0.1:4471",
  hostname: "127.0.0.1",
};
for (let i = 0; i < Deno.args.length; i++) {
  const [flag, inline] = Deno.args[i].split(/=(.*)/s, 2);
  const name = flag.replace(/^--/, "");
  if (!flag.startsWith("--") || !["port", "origin", "driver-socket", "hostname"].includes(name)) {
    throw Error(`unknown argument ${Deno.args[i]}`);
  }
  args[name] = inline ?? Deno.args[++i];
}

function defaultSocket(): string {
  // A scoped lab session names its own socket directory in the SteamVR settings.
  try {
    const settings = JSON.parse(
      Deno.readTextFileSync(`${Deno.env.get("HOME")}/.local/share/Steam/config/steamvr.vrsettings`),
    );
    const directory = settings.driver_petplay?.socketDirectory;
    if (directory) return `${directory}/control.sock`;
  } catch { /* fall through to the default */ }
  return `/run/user/${Deno.uid()}/petplay_ovrdriver/control.sock`;
}
const socketPath = args["driver-socket"] ?? defaultSocket();

const postal = new PostalService();
const driver = await attachOpenVrDriverProxy(postal, socketPath);
async function send<T>(type: string, payload: unknown = null): Promise<T> {
  const value = await postal.PostMessage({ target: driver, type, payload }, true) as T & {
    __actorError?: { message: string };
  };
  if (value?.__actorError) throw Error(value.__actorError.message);
  return value;
}
/** The synthetic headset's eyes as clients need them; follows every eye switch. */
function sourceFrom(profile: Record<string, number | boolean>) {
  return {
    fovTan: {
      left: Number(profile.fovTanLeft ?? 1),
      right: Number(profile.fovTanRight ?? 1),
      up: Number(profile.fovTanUp ?? 1),
      down: Number(profile.fovTanDown ?? 1),
    },
    ipdMeters: Number(profile.ipdMeters),
    displayEyeWidth: Number(profile.displayEyeWidth),
    displayEyeHeight: Number(profile.displayEyeHeight),
  };
}
let source = sourceFrom(await send<Record<string, number | boolean>>("GETDISPLAYPROFILE"));
/**
 * Switches the synthetic eyes live (driver SETDISPLAYEYES) and tells the client. The streamed
 * picture keeps its size; only what each eye's half shows changes.
 */
async function setEyes(socket: WebSocket, eyes: XrEyesRequest): Promise<void> {
  try {
    source = sourceFrom(await send("SETDISPLAYEYES", eyes));
    console.log(`XR_BRIDGE_EYES ${JSON.stringify(source)}`);
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ version: 1, type: "xr-bridge-eyes", source }));
    }
  } catch (error) {
    // A driver without live eyes keeps its fixed profile; the client keeps the hello's.
    console.error("XR_BRIDGE_EYES_FAILED", String(error));
  }
}
console.log(`XR_BRIDGE_DRIVER socket=${socketPath} source=${JSON.stringify(source)}`);

let active: WebSocket | null = null;
/** SteamVR, for each controller's tip transform; opened on the first client. */
let aim: OpenVrControllerAim | null = null;
const port = Number(args.port);
Deno.serve({
  hostname: args.hostname,
  port,
  onListen: () =>
    console.log(`XR_BRIDGE_READY ws://${args.hostname}:${port}/xr origin=${args.origin}`),
}, (req) => {
  if (new URL(req.url).pathname !== "/xr") return new Response("Not found", { status: 404 });
  if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("WebSocket required", { status: 426 });
  }
  if (req.headers.get("origin") !== args.origin) {
    return new Response("Origin mismatch", { status: 403 });
  }
  const { socket, response } = Deno.upgradeWebSocket(req, { idleTimeout: 10 });
  // The newest client takes over: a reloaded page or a headset picking up from a laptop must not
  // wait out the old socket. Its close releases the devices before this one drives them.
  const previous = active;
  active = socket;
  if (previous) {
    console.log("XR_BRIDGE_TAKEOVER");
    previous.close(4001, "Another client took over");
  }
  const writer = new XrDriverWriter(send);
  let frames = 0, lastSequence = -1, closed = false;
  const report = setInterval(() => {
    console.log(
      `XR_BRIDGE_STATS frames/s=${frames} driverFailures=${writer.failures}${
        writer.lastError ? ` last=${writer.lastError}` : ""
      }`,
    );
    frames = 0;
  }, 5000);
  // What the keys drive (the 2D controller's VRChat mode): VRChat while it has the scene and the
  // dashboard is closed, SteamVR otherwise. Sent on each change.
  let mode = "";
  let vrchat = false;
  // After a model switch, the page needs the new tips (each model has its own): poll briefly
  // until SteamVR reports the switched render model instead of racing a fixed timeout.
  let aimGeneration = 0;
  const sendAim = (expectedHidden?: boolean) => {
    const gen = ++aimGeneration;
    let attempts = 0;
    const poll = () => {
      if (gen !== aimGeneration || active !== socket || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      attempts++;
      if (expectedHidden !== undefined && aim && attempts < 10) {
        const current = aim.models();
        const ready = [current.left, current.right].some((m) =>
          m != null && m.includes("petplay_touch_hidden_") === expectedHidden
        );
        if (!ready) {
          setTimeout(poll, 100);
          return;
        }
      }
      try {
        socket.send(JSON.stringify({ version: 1, type: "xr-bridge-aim", aim: aim?.read() ?? {} }));
      } catch (error) {
        console.error("XR_BRIDGE_AIM_FAILED", String(error));
      }
    };
    setTimeout(poll, 120);
  };
  const setModels = (hidden: boolean) => {
    const next = hidden && vrchat;
    const changed = writer.models.hidden !== hidden || writer.models.vrchatAim !== next;
    const done = writer.setModelsHidden(hidden, vrchat);
    if (changed) void done.then(() => sendAim(hidden), () => {});
  };
  const watchMode = setInterval(() => {
    if (active !== socket || !aim || socket.readyState !== WebSocket.OPEN) return;
    let scene;
    try {
      scene = aim.scene();
    } catch {
      return;
    }
    const next = scene.app === "vrchat" && !scene.dashboard ? "vrchat" : "steamvr";
    const key = `${next} app=${scene.app} dashboard=${scene.dashboard}`;
    if (key === mode) return;
    mode = key;
    vrchat = next === "vrchat";
    // Hidden hands aim along VRChat's ray while it has the keys (see setModels).
    if (writer.models.hidden) setModels(true);
    console.log(`XR_BRIDGE_MODE ${key}`);
    socket.send(JSON.stringify({ version: 1, type: "xr-bridge-mode", mode: next, ...scene }));
  }, 500);
  // Which display has PetPlay's keyboard, for the page: its keys go there instead of moving the
  // head or playing VRChat. Polled; PetPlay may not be running.
  let keyboardDisplay: string | null | undefined;
  let focusPolling = false;
  const watchKeyboard = setInterval(async () => {
    if (focusPolling || active !== socket || socket.readyState !== WebSocket.OPEN) return;
    focusPolling = true;
    let display: string | null = null;
    try {
      display = (await petplayMessage<{ display: string | null }>("webxr", "KEYBOARDFOCUS"))
        ?.display ?? null;
    } catch {
      // No PetPlay: no display has the keyboard.
    } finally {
      focusPolling = false;
    }
    if (display === keyboardDisplay || socket.readyState !== WebSocket.OPEN) return;
    keyboardDisplay = display;
    console.log(`XR_BRIDGE_KEYBOARD display=${display}`);
    socket.send(JSON.stringify({ version: 1, type: "xr-bridge-keyboard", display }));
  }, 150);
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(report);
    clearInterval(watchMode);
    clearInterval(watchKeyboard);
    if (active !== socket) {
      // Taken over: the new client already drives the devices; releasing would undo it.
      return;
    }
    active = null;
    mouseQueue = mouseQueue.then(async () => {
      for (const hand of ["left", "right"] as const) {
        await petplayMessage("webxr", "DESKTOPM2", { hand, down: false }).catch(() => {});
      }
    });
    writer.release().then(
      () => console.log("XR_BRIDGE_RELEASED"),
      (error) => console.error("XR_BRIDGE_RELEASE_FAILED", String(error)),
    );
  };
  socket.onopen = () => {
    // A reloaded/taking-over page cannot leave the previous page's desktop button held.
    mouseQueue = mouseQueue.then(async () => {
      for (const hand of ["left", "right"] as const) {
        await petplayMessage("webxr", "DESKTOPM2", { hand, down: false }).catch(() => {});
      }
    });
    aim ??= OpenVrControllerAim.open();
    let tips = {};
    try {
      tips = aim?.read() ?? {};
    } catch (error) {
      console.error("XR_BRIDGE_AIM_FAILED", String(error));
    }
    socket.send(JSON.stringify({ version: 1, type: "xr-bridge", source, aim: tips }));
  };
  socket.onmessage = (event) => {
    try {
      if (typeof event.data !== "string" || event.data.length > 4096) throw Error("Invalid packet");
      if (active !== socket) return; // Taken over; anything still in flight is stale.
      const raw = JSON.parse(event.data);
      if (raw?.type === "heartbeat") return;
      const message = parseXrMessage(raw);
      if (message.type === "controller-models") {
        setModels(message.hidden);
        return;
      }
      if (message.type === "desktop-m2") {
        mouseQueue = mouseQueue.then(async () => {
          const result = await petplayMessage<{ handled: boolean }>("webxr", "DESKTOPM2", {
            hand: message.hand, down: message.down,
          }).catch(() => ({ handled: false }));
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
            version: 1, type: "xr-bridge-m2", request: message.request, handled: result?.handled === true,
          }));
        }).catch((error) => console.error("XR_BRIDGE_M2_FAILED", String(error)));
        return;
      }
      if (message.type === "desktop-key") {
        sendDesktopKey(message.code, message.down);
        return;
      }
      if (message.type === "vrchat-text") {
        if (message.to === "chatbox") {
          // VRChat's OSC (127.0.0.1:9000).
          void sendOsc("/chatbox/input", message.text, true, true).catch(() => {});
        } else {
          // KDE's clipboard (Klipper), which Wayland and XWayland apps, VRChat under Proton
          // included, paste from.
          void new Deno.Command("busctl", {
            args: [
              "--user",
              "call",
              "org.kde.klipper",
              "/klipper",
              "org.kde.klipper.klipper",
              "setClipboardContents",
              "s",
              message.text,
            ],
            stdout: "null",
            stderr: "null",
          }).output().catch(() => {});
        }
        console.log(`XR_BRIDGE_TEXT to=${message.to} ${message.text.length} chars`);
        return;
      }
      if (message.type === "display-eyes") {
        void setEyes(socket, message.eyes);
        return;
      }
      if (message.type === "xr-views") {
        // A headset entering VR: give the synthetic eyes its own views.
        const suggested = suggestProfile(message);
        console.log(`XR_VIEWS suggested driver_petplay=${JSON.stringify(suggested)}`);
        void setEyes(socket, {
          fovTangents: [
            suggested.fovTanLeft,
            suggested.fovTanRight,
            suggested.fovTanUp,
            suggested.fovTanDown,
          ],
          ipdMeters: suggested.ipdMeters,
          ...(suggested.renderWidth && suggested.renderHeight
            ? { renderWidth: suggested.renderWidth, renderHeight: suggested.renderHeight }
            : {}),
        });
        return;
      }
      // Ordered transport; a non-increasing sequence means a confused or replayed sender.
      if (message.sequence <= lastSequence) throw Error("Stale sequence");
      lastSequence = message.sequence;
      frames++;
      void writer.apply(message);
    } catch (error) {
      socket.close(1008, String(error).slice(0, 100));
      close();
    }
  };
  socket.onclose = close;
  socket.onerror = close;
  console.log("XR_BRIDGE_CONNECTED");
  return response;
});

// The dev loop PetPlay uses (stageforge HotReload): a save that passes `deno task check` is
// patched into this running bridge, so the socket, the driver proxy and the browser's session
// survive. A change a patch can't carry (top-level code) logs "restart to apply": then
// `deno task lab restart bridge`, and the page reconnects by itself.
postal.enableHotReload({ check: [Deno.execPath(), "task", "check"] }).catch((error) =>
  console.warn("[hot] hot reload unavailable:", error)
);
