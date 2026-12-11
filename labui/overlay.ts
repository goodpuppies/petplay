/// <reference lib="dom" />
/**
 * The lab page's UI overlay (`protocol.ts`), built to `/ui/overlay.js` by `server.ts` and loaded
 * by the page: a transparent canvas over the video that draws the UI server's scene store.
 *
 * Input: the UI gets what lands on it, decided here per event by hitting the replica's UI
 * ({@link SceneView.hitsUi}): a press on the UI and everything up to its release, moves over the
 * UI (and the first one off it, so it sees the pointer leave), and the wheel over it. The rest
 * goes on to the video and the 2D controller untouched, as do drags that started on the video
 * and anything while the pointer is locked (right-drag look). Keys go to the UI only while its
 * text field is open.
 */
import * as THREE from "npm:three@0.187.0";
import { decodeDelta, SceneStore, StoreDivergence } from "../submodules/raythree/src/store/mod.ts";
import { SceneView, viewState } from "../web/scene-stream/sceneView.ts";
import type { TabDomEvent } from "../rdp/classes/tabProtocol.ts";
import type { FromLabUi, Overlay, OverlayHost, PageState, ToLabUi } from "./protocol.ts";

const RECONNECT_MS = 1000;
const STATE_MS = 250;
/** The page's own chrome comes back only after the UI has been gone this long (not on a save). */
const CHROME_FALLBACK_MS = 3000;

const mods = (e: KeyboardEvent | MouseEvent) => ({
  shiftKey: e.shiftKey,
  ctrlKey: e.ctrlKey,
  altKey: e.altKey,
  metaKey: e.metaKey,
});

export function attach(host: OverlayHost): Overlay {
  const canvas = document.createElement("canvas");
  Object.assign(canvas.style, {
    position: "fixed",
    inset: "0",
    width: "100vw",
    height: "100dvh",
    pointerEvents: "none",
    zIndex: "1",
    // Its own, whatever the page's CSS says about canvases: the video must show through.
    background: "transparent",
  });
  document.body.append(canvas);
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x000000, 0);
  const replica = new SceneStore();
  const view = new SceneView(replica);
  view.scene.background = null;
  const camera = new THREE.Camera();
  camera.matrixAutoUpdate = false;

  let socket: WebSocket | null = null;
  let detached = false;
  let shown = false;
  let build: string | null = null;
  let keysToUi = false;
  let lastState = "";
  let chromeTimer: ReturnType<typeof setTimeout> | undefined;
  const uiPointers = new Set<number>();
  let hovering = false;

  const send = (message: ToLabUi) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const viewport = () => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio });
  const resize = () => {
    renderer.setPixelRatio(devicePixelRatio);
    renderer.setSize(innerWidth, innerHeight, false);
    viewState.dirty = true;
    send({ viewport: viewport() });
  };
  const sendState = (force = false) => {
    const state: PageState = host.state();
    const json = JSON.stringify(state);
    if (!force && json === lastState) return;
    lastState = json;
    send({ page: state });
  };

  function connect() {
    if (detached) return;
    const url = new URL("/ui/ws", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    socket = ws;
    ws.onopen = () => {
      resize();
      sendState(true);
    };
    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        try {
          const delta = decodeDelta(new Uint8Array(event.data));
          replica.apply(delta);
          send({ ack: delta.toTick });
          if (!shown) {
            shown = true;
            clearTimeout(chromeTimer);
            host.showChrome(false);
          }
        } catch (error) {
          if (!(error instanceof StoreDivergence)) console.error("lab ui:", error);
          send({ resync: true });
        }
        return;
      }
      const message = JSON.parse(event.data) as FromLabUi;
      if ("build" in message) {
        if (build != null && message.build !== build) host.reload(message.build);
        build = message.build;
      } else if ("camera" in message) {
        camera.projectionMatrix.fromArray(message.camera.projection);
        camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
        camera.matrixWorld.fromArray(message.camera.world);
        camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
        viewState.dirty = true;
      } else if ("action" in message) {
        if (message.action.type === "keys") keysToUi = message.action.to === "ui";
        else host.act(message.action);
      } else if ("pageEval" in message) {
        // The debug endpoint (`server.ts`): run the server's code here and send back the result.
        const { id, code } = message.pageEval;
        const run = new Function(
          "ctx",
          `return (async () => { const { renderer, canvas, view, camera, replica } = ctx; ${code} })();`,
        ) as (ctx: unknown) => Promise<unknown>;
        run({ renderer, canvas, view, camera, replica }).then(
          (value) => send({ pageEvalResult: { id, ok: true, value: JSON.stringify(value) ?? "undefined" } }),
          (error) => send({ pageEvalResult: { id, ok: false, value: String(error?.stack ?? error) } }),
        );
      }
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      keysToUi = false;
      uiPointers.clear();
      hovering = false;
      if (detached) return;
      // A new connection starts from a snapshot, which replaces the replica.
      shown = false;
      clearTimeout(chromeTimer);
      chromeTimer = setTimeout(() => {
        if (!shown) {
          host.showChrome(true);
          renderer.clear();
        }
      }, CHROME_FALLBACK_MS);
      setTimeout(connect, RECONNECT_MS);
    };
  }

  // Hit testing: the pointer's ray through the replica's UI, in the camera the server drew with.
  const raycaster = new THREE.Raycaster();
  const near = new THREE.Vector3(), far = new THREE.Vector3();
  const overUi = (event: MouseEvent) => {
    if (!shown) return false;
    const x = (event.clientX / innerWidth) * 2 - 1, y = 1 - (event.clientY / innerHeight) * 2;
    near.set(x, y, -1).applyMatrix4(camera.projectionMatrixInverse).applyMatrix4(camera.matrixWorld);
    far.set(x, y, 1).applyMatrix4(camera.projectionMatrixInverse).applyMatrix4(camera.matrixWorld);
    raycaster.set(near, far.sub(near).normalize());
    view.update(camera);
    return view.hitsUi(raycaster);
  };
  const forwardPointer = (event: PointerEvent | MouseEvent) => {
    const p = event as PointerEvent;
    send({
      dom: {
        type: event.type as "pointermove",
        offsetX: event.clientX,
        offsetY: event.clientY,
        pointerId: p.pointerId ?? 1,
        pointerType: p.pointerType || "mouse",
        button: event.button,
        buttons: event.buttons,
        ...mods(event),
      } satisfies TabDomEvent,
    });
  };
  const take = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const locked = () => document.pointerLockElement != null;

  const onPointerDown = (event: PointerEvent) => {
    if (locked() || !overUi(event)) return;
    uiPointers.add(event.pointerId);
    forwardPointer(event);
    take(event);
  };
  const onPointerMove = (event: PointerEvent) => {
    if (locked()) return;
    const captured = uiPointers.has(event.pointerId);
    // A drag that started on the video stays the video's.
    const over = captured || (event.buttons === 0 && overUi(event));
    if (over || hovering) forwardPointer(event);
    hovering = over;
    if (over) take(event);
  };
  const onPointerUp = (event: PointerEvent) => {
    if (!uiPointers.delete(event.pointerId)) return;
    forwardPointer(event);
    take(event);
  };
  const onWheel = (event: WheelEvent) => {
    if (locked() || event.buttons !== 0 || !overUi(event)) return;
    send({
      dom: {
        type: "wheel",
        offsetX: event.clientX,
        offsetY: event.clientY,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        ...mods(event),
      },
    });
    take(event);
  };
  const onContextMenu = (event: MouseEvent) => {
    if (!locked() && overUi(event)) take(event);
  };
  const onKey = (event: KeyboardEvent) => {
    if (!keysToUi) return;
    event.stopImmediatePropagation();
    // Let the browser's paste through; it arrives as a paste event.
    const paste = (event.ctrlKey || event.metaKey) && event.code === "KeyV";
    if (!paste) event.preventDefault();
    send({
      dom: {
        type: event.type as "keydown",
        code: event.code,
        key: event.key,
        repeat: event.repeat,
        ...mods(event),
      },
    });
  };
  const onPaste = (event: ClipboardEvent) => {
    if (!keysToUi) return;
    const text = event.clipboardData?.getData("text/plain");
    if (text) send({ paste: text.slice(0, 4096) });
    take(event);
  };

  const listeners: [string, EventListener][] = [
    ["pointerdown", onPointerDown as EventListener],
    ["pointermove", onPointerMove as EventListener],
    ["pointerup", onPointerUp as EventListener],
    ["pointercancel", onPointerUp as EventListener],
    ["wheel", onWheel as EventListener],
    ["contextmenu", onContextMenu as EventListener],
    ["keydown", onKey as EventListener],
    ["keyup", onKey as EventListener],
    ["paste", onPaste as EventListener],
  ];
  // Capturing on the window runs before the video canvas's own listeners.
  for (const [type, listener] of listeners) {
    addEventListener(type, listener, { capture: true, passive: false });
  }
  addEventListener("resize", resize);
  const stateTimer = setInterval(() => sendState(), STATE_MS);

  let frame = 0;
  const draw = () => {
    frame = requestAnimationFrame(draw);
    if (!shown) return;
    view.update(camera);
    if (!viewState.dirty) return;
    viewState.dirty = false;
    renderer.render(view.scene, camera);
  };
  frame = requestAnimationFrame(draw);
  resize();
  connect();
  // For DevTools and tests.
  const debug = globalThis as { petplayLabUi?: unknown };
  debug.petplayLabUi = {
    replica,
    view,
    state: () => ({ connected: socket?.readyState === WebSocket.OPEN, shown, keysToUi, build }),
    items: () => replica.size("items"),
    openText: () => overlay.openText(),
  };

  const overlay: Overlay = {
    openText() {
      if (!shown) return false;
      keysToUi = true;
      send({ openText: true });
      return true;
    },
    detach() {
      detached = true;
      socket?.close();
      socket = null;
      clearInterval(stateTimer);
      clearTimeout(chromeTimer);
      cancelAnimationFrame(frame);
      for (const [type, listener] of listeners) {
        removeEventListener(type, listener, { capture: true });
      }
      removeEventListener("resize", resize);
      renderer.dispose();
      canvas.remove();
      delete debug.petplayLabUi;
    },
  };
  return overlay;
}
