/**
 * One page's UI (`protocol.ts`): a worker per connection, so each page gets its own headless tab
 * (the tab's globals, such as `innerWidth`, are the worker's). `server.ts` relays the page's
 * messages in and posts what this sends out to the page.
 *
 * Keys reach the UI only while its text field is open; they are handled here rather than in the
 * app, so the field keeps no React state of its own.
 */
/// <reference lib="deno.worker" />
import React from "react";
import { type BrowserTab, createBrowserTab } from "../rdp/classes/browserTab.ts";
import { SceneFeed } from "../rdp/classes/sceneFeed.ts";
import { isTabDomEvent, isViewport } from "../rdp/classes/tabProtocol.ts";
import { LabApp, type TextField } from "./app.tsx";
import type { FromLabUi, PageAction, PageState, ToLabUi } from "./protocol.ts";

const FRAME_MS = 1000 / 30;
/** Each limit VRChat takes: its keyboard's paste, and the chatbox. */
const MAX_TEXT = 2048;
const MAX_CHATBOX = 144;

let tab: BrowserTab | null = null;
let starting: Promise<void> | null = null;
const feed = new SceneFeed();
let page: PageState | null = null;
let text: TextField = { open: false, value: "" };
let lastCamera = "";

function post(message: FromLabUi | Uint8Array): void {
  const worker = self as unknown as { postMessage(data: unknown, transfer?: Transferable[]): void };
  if (message instanceof Uint8Array) worker.postMessage(message, [message.buffer as ArrayBuffer]);
  else worker.postMessage(message);
}

function act(action: PageAction): void {
  post({ action });
}

function render(): void {
  tab?.render(<LabApp page={page} text={text} act={act} />);
}

function setText(next: TextField): void {
  const opened = next.open && !text.open, closed = !next.open && text.open;
  text = next;
  if (opened) act({ type: "keys", to: "ui" });
  if (closed) act({ type: "keys", to: "video" });
  render();
}

function onKey(event: { type: string; key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) {
  if (!text.open || event.type !== "keydown") return;
  const { key } = event;
  if (key === "Escape" || key === "Tab") setText({ open: false, value: text.value });
  else if (key === "Enter") {
    const to = event.shiftKey ? "chatbox" : "clipboard";
    const value = text.value.slice(0, to === "chatbox" ? MAX_CHATBOX : MAX_TEXT);
    if (value) act({ type: "text", text: value, to });
    setText({ open: false, value: "" });
  } else if (key === "Backspace") {
    setText({ ...text, value: [...text.value].slice(0, -1).join("") });
  } else if ([...key].length === 1 && !event.ctrlKey && !event.metaKey) {
    setText({ ...text, value: (text.value + key).slice(0, MAX_TEXT) });
  }
}

function frame(): void {
  if (!tab) return;
  try {
    tab.frame();
    feed.write(tab.scene, tab.camera);
    const camera = tab.camera;
    camera.updateMatrixWorld();
    const view = JSON.stringify([camera.projectionMatrix.elements, camera.matrixWorld.elements]);
    if (view !== lastCamera) {
      lastCamera = view;
      post({
        camera: {
          projection: [...camera.projectionMatrix.elements],
          world: [...camera.matrixWorld.elements],
        },
      });
    }
    const bytes = feed.next();
    if (bytes) post(bytes);
  } catch (error) {
    console.error("lab ui frame:", error);
  }
}

self.onmessage = (event: MessageEvent<ToLabUi>) => {
  const message = event.data;
  if ("viewport" in message) {
    if (!isViewport(message.viewport)) return;
    if (tab) tab.resize(message.viewport);
    else {
      starting ??= createBrowserTab(message.viewport).then((created) => {
        tab = created;
        render();
        setInterval(frame, FRAME_MS);
      });
    }
  } else if ("dom" in message) {
    if (!tab || !isTabDomEvent(message.dom)) return;
    if (message.dom.type === "keydown" || message.dom.type === "keyup") onKey(message.dom);
    else tab.dispatch(message.dom);
  } else if ("ack" in message) feed.acked(message.ack);
  else if ("resync" in message) feed.resync();
  else if ("page" in message) {
    page = message.page;
    render();
  } else if ("openText" in message) {
    if (!text.open) setText({ open: true, value: text.value });
  } else if ("paste" in message && typeof message.paste === "string" && text.open) {
    setText({ ...text, value: (text.value + message.paste.replace(/[\r\n]+/g, " ")).slice(0, MAX_TEXT) });
  }
};
