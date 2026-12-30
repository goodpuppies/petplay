/**
 * Scene stream server (markdown/scene-stream, P4): serves the scene store to browser renderers.
 *
 * Runs inside the webxr worker. Each published frame is written into a `SceneStore`; each
 * connected client receives "latest since its ack" (or a snapshot) as one binary delta, with at
 * most one delta in flight per client. Tracked poses travel separately as small JSON messages, so
 * they never dirty the store.
 *
 * Clients may also send pointer input as `{ pointer: ViewPointerMessage }`: ordinary pointer
 * events plus the camera the client drew with. They go through pmndrs on the live scene
 * (`viewRemotePointer.ts`), the same interaction path as the desktop window and VR controllers;
 * the results (hover, presses, drags) come back through the store like any other change.
 * Navigation is the shared `desktopNavigation.ts`, run here per view: the client renders with
 * the `{ view: matrixWorld }` it is sent, and places it with `{ aim: { position, target } }`.
 *
 * With `media`, displays' pixels stream too: a native encoder (`sceneStreamMedia.ts`) is fed by
 * the display overlay host's capture, and clients are told `{ media: { feeds } }` (port and
 * certificate fingerprint per feed id) so they receive it over WebTransport themselves. The store
 * only says where a feed appears (`videoSurface` items).
 *
 * HTTP on the same port: `/` the viewer page, `/viewer.js` its bundle
 * (`deno task scene-stream:build`), `/scene` the WebSocket. Loopback only unless a hostname is
 * given; expose remote access deliberately (for example through `tailscale serve`).
 *
 * With `PETPLAY_SCENE_STREAM_TOKEN`, `/scene` needs `?token=` too: PetPlay's Android app sets one, as
 * any other app on the phone can reach its loopback. Its viewer is the user's own screen, so nothing
 * says that the scene is watched.
 *
 * Start with `PETPLAY_SCENE_STREAM_PORT=<port>` in the environment of the PetPlay server, or from
 * the agent REPL inside the webxr worker:
 * `import(new URL("../classes/sceneStreamServer.ts", moduleUrl).href).then((m) => m.startSceneStream({ port: 3993 }))`.
 */
import * as THREE from "three";
import { PostMan } from "../submodules/stageforge/mod.ts";
import { DesktopMediaFeed, type MediaFeedInfo } from "./sceneStreamMedia.ts";
import { logNotice } from "./logging.ts";
import type { ExtractionResult } from "../submodules/raythree/src/lib.ts";
import { encodeDelta, type TrackedSpace } from "../submodules/raythree/src/store/mod.ts";
import type { OverlayAssetCache } from "./overlaySceneDelivery.ts";
import type { RenderAnchorSpace } from "./overlayRenderTracking.ts";
import { PetplaySceneStoreWriter } from "./sceneStoreWriter.ts";
import { createViewRemotePointer, type ViewRemotePointer } from "./viewRemotePointer.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";

export interface SceneStreamOptions {
  port: number;
  hostname?: string;
  /** Stream the desktop feed for displays (needs a VA-API GPU encoder). */
  media?: {
    port: number;
    /** Where browsers reach the encoder; defaults to `hostname`. */
    host?: string;
    fps?: number;
    bitrate?: number;
    /** Publish the display overlay host's capture to it (default true). */
    attachDesktopCapture?: boolean;
  };
}

export interface SceneStreamStatus {
  url: string;
  tick: number;
  clients: number;
  items: number;
  framesPublished: number;
  deltasSent: number;
  bytesSent: number;
  lastError: string | null;
  media: { feeds: Record<string, MediaFeedInfo>; state: string; attachedTo: string | null; restarts: number };
}

const TOKEN = Deno.env.get("PETPLAY_SCENE_STREAM_TOKEN");
const VIEWER_DIR = new URL("../web/scene-stream/", import.meta.url);
const BUNDLE = new URL("../dist/scene-stream/viewer.js", import.meta.url);
/** A client that has not acked for this long gets a snapshot next. */
const ACK_TIMEOUT_MS = 5000;
/** `host`: where the encoder serves, when that is not where the page is from. */
export type StreamedFeed = MediaFeedInfo & { host?: string };

/** Delay before replacing a media worker that exited; doubles while starts keep failing. */
const MEDIA_RESTART_MS = 1000;

const ANCHOR_SPACE: Readonly<Partial<Record<RenderAnchorSpace, TrackedSpace>>> = {
  head: "viewer",
  "left-hand": "left-grip",
  "right-hand": "right-grip",
  "left-ray": "left-ray",
  "right-ray": "right-ray",
};

type Client = {
  socket: WebSocket;
  /** Producer tick the client's replica equals; null until it has a snapshot. */
  ack: number | null;
  inFlightSince: number | null;
  lastPoses: string;
  /** Created on the client's first pointer message. */
  pointer: ViewRemotePointer | null;
};

let nextClient = 1;

class SceneStream {
  readonly writer = new PetplaySceneStoreWriter();
  readonly store = this.writer.store;
  private readonly clients = new Set<Client>();
  private readonly server: Deno.HttpServer;
  private assetVersion = 0;
  private anchors = new Map<RenderAnchorSpace, THREE.Object3D>();
  private anchorsFoundAt = -Infinity;
  /** Wrist menu and notice mounts and the tracked space carrying each (views make them a HUD). */
  private mounts: { object: THREE.Object3D; anchor: THREE.Object3D; space: TrackedSpace }[] = [];
  private poses = "{}";
  private scene: THREE.Object3D | null = null;
  private media: DesktopMediaFeed | null = null;
  private mediaState = "off";
  private ownFeeds: Record<string, StreamedFeed> = {};
  private remoteFeeds: Record<string, StreamedFeed> = {};
  private mediaMessage = JSON.stringify({ media: { feeds: {} } });
  private mediaAttachedTo: string | null = null;
  private mediaRestarts = 0;
  /** Restarts since a worker last came up; backs the retry delay off. */
  private mediaFailures = 0;
  private stopped = false;
  framesPublished = 0;
  deltasSent = 0;
  bytesSent = 0;
  lastError: string | null = null;

  constructor(readonly options: SceneStreamOptions) {
    this.server = Deno.serve({
      port: options.port,
      hostname: options.hostname ?? "127.0.0.1",
      onListen: () => {},
    }, (request) => this.handle(request));
    if (options.media) void this.startMedia(options.media);
  }

  /** The media socket of the encoder, once running; the host attaches its capture to it. */
  private async startMedia(media: NonNullable<SceneStreamOptions["media"]>, socketPath?: string): Promise<void> {
    this.mediaState = "starting";
    try {
      const feed = await DesktopMediaFeed.start({
        host: media.host ?? this.options.hostname ?? "127.0.0.1",
        port: media.port,
        fps: media.fps,
        bitrate: media.bitrate,
        socketPath,
        actorFeedId: "scene-stream-desktop",
      });
      if (this.stopped) {
        await feed.stop();
        return;
      }
      this.media = feed;
      this.mediaState = "running";
      this.mediaFailures = 0;
      this.setFeeds({ desktop: feed.info });
      void feed.exited.then((status) => {
        if (this.media !== feed) return;
        this.media = null;
        this.mediaState = `exited (${status.code}), restarting`;
        this.lastError = `media: ${feed.log.at(-1) ?? "exited"}`;
        this.setFeeds({});
        this.restartMedia(media, feed.socketPath);
      });
    } catch (error) {
      this.mediaState = "failed, retrying";
      this.lastError = `media: ${error}`;
      this.restartMedia(media, socketPath);
    }
  }

  /**
   * A replacement feed on the same socket path: the capture helper stays attached and
   * reconnects by itself. Browsers see the new certificate in the next media message.
   */
  private restartMedia(media: NonNullable<SceneStreamOptions["media"]>, socketPath?: string): void {
    this.mediaRestarts++;
    const delay = Math.min(30_000, MEDIA_RESTART_MS * 2 ** Math.min(this.mediaFailures++, 5));
    setTimeout(() => {
      if (!this.stopped && !this.media) void this.startMedia(media, socketPath);
    }, delay);
  }

  private setFeeds(feeds: Record<string, MediaFeedInfo>): void {
    this.ownFeeds = feeds;
    this.sendFeeds();
  }

  /** Feeds from other computers, which clients receive straight from them. */
  setRemoteFeeds(feeds: Record<string, StreamedFeed>): void {
    this.remoteFeeds = feeds;
    this.sendFeeds();
  }

  private sendFeeds(): void {
    const message = JSON.stringify({ media: { feeds: { ...this.remoteFeeds, ...this.ownFeeds } } });
    if (message === this.mediaMessage) return;
    this.mediaMessage = message;
    for (const client of this.clients) {
      if (client.socket.readyState === WebSocket.OPEN) client.socket.send(this.mediaMessage);
    }
  }

  /** Once the overlay host is known, its capture also feeds the encoder. */
  private attachDesktopCapture(host: string | null): void {
    if (!this.media || !host || this.mediaAttachedTo === host) return;
    if (this.options.media?.attachDesktopCapture === false) return;
    PostMan.PostMessage({ target: host, type: "SETDESKTOPMEDIASOCKET", payload: { path: this.media.socketPath } });
    this.mediaAttachedTo = host;
  }

  private detachDesktopCapture(): void {
    const host = this.mediaAttachedTo;
    this.mediaAttachedTo = null;
    if (!host) return;
    try {
      PostMan.PostMessage({ target: host, type: "SETDESKTOPMEDIASOCKET", payload: { path: null } });
    } catch { /* host gone */ }
  }

  get url(): string {
    return `http://${this.options.hostname ?? "127.0.0.1"}:${this.options.port}/`;
  }

  /** One frame from the webxr worker. Never throws into the frame loop. */
  publish(
    payload: WebXRRaythreeRenderPayload,
    assets: OverlayAssetCache,
    scene: THREE.Object3D | null,
    displayOverlayHost: string | null = null,
  ) {
    try {
      this.attachDesktopCapture(displayOverlayHost);
      // The extractor's asset batches are deltas; the cache holds their union, so a stream started
      // late still gets every asset the scene uses.
      const extraction: ExtractionResult = {
        ...payload.leftEye,
        assets: assets.since(this.assetVersion),
      };
      this.assetVersion = assets.version;
      this.writer.write(extraction, payload.ui, scene);
      this.framesPublished++;
      this.scene = scene;
      for (const client of this.clients) {
        client.pointer?.update();
        const view = client.pointer?.takeViewMatrix();
        if (view && client.socket.readyState === WebSocket.OPEN) {
          client.socket.send(JSON.stringify({ view }));
        }
      }
      const poses = this.collectPoses(payload, scene);
      this.poses = JSON.stringify({ poses, mounts: this.collectMounts() });
      for (const client of this.clients) this.pump(client);
      this.truncateJournal();
    } catch (error) {
      this.lastError = String(error instanceof Error ? error.stack ?? error : error);
    }
  }

  status(): SceneStreamStatus {
    return {
      url: this.url,
      tick: this.store.tick,
      clients: this.clients.size,
      items: this.store.size("items"),
      framesPublished: this.framesPublished,
      deltasSent: this.deltasSent,
      bytesSent: this.bytesSent,
      lastError: this.lastError,
      media: {
        feeds: JSON.parse(this.mediaMessage).media.feeds,
        state: this.mediaState,
        attachedTo: this.mediaAttachedTo,
        restarts: this.mediaRestarts,
      },
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.detachDesktopCapture();
    const media = this.media;
    this.media = null;
    await media?.stop();
    for (const client of this.clients) {
      client.pointer?.destroy();
      client.socket.close();
    }
    this.clients.clear();
    await this.server.shutdown();
  }

  private async handle(request: Request): Promise<Response> {
    const { pathname: path, searchParams } = new URL(request.url);
    if (path === "/scene") {
      if (TOKEN && searchParams.get("token") !== TOKEN) {
        return new Response("Wrong token", { status: 403 });
      }
      if (request.headers.get("upgrade") !== "websocket") {
        return new Response("WebSocket only", { status: 426 });
      }
      const { socket, response } = Deno.upgradeWebSocket(request);
      this.attach(socket);
      return response;
    }
    try {
      if (path === "/" || path === "/index.html") {
        return new Response(await Deno.readFile(new URL("index.html", VIEWER_DIR)), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (path === "/viewer.js") {
        return new Response(await Deno.readFile(BUNDLE), {
          headers: { "content-type": "text/javascript", "cache-control": "no-store" },
        });
      }
    } catch (error) {
      return new Response(`Not built: ${error}`, { status: 500 });
    }
    return new Response("Not found", { status: 404 });
  }

  private attach(socket: WebSocket): void {
    socket.binaryType = "arraybuffer";
    const client: Client = { socket, ack: null, inFlightSince: null, lastPoses: "", pointer: null };
    const label = `scene-view-${nextClient++}`;
    socket.onopen = () => {
      this.clients.add(client);
      // They see what is in your headset, so say so.
      if (this.clients.size === 1 && !TOKEN) {
        logNotice(["webxr", "sceneStream"], "Your scene is being watched", {}, {
          id: "scene-stream",
          icon: "👀",
        });
      }
      socket.send(this.mediaMessage);
      this.pump(client);
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      let message: {
        ack?: unknown;
        resync?: unknown;
        pointer?: unknown;
        aim?: { position?: unknown; target?: unknown };
        feedStatus?: unknown;
      };
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.pointer !== undefined || message.aim !== undefined) {
        try {
          if (!this.scene) throw Error("Scene not ready");
          client.pointer ??= createViewRemotePointer(this.scene, label);
          if (message.aim) client.pointer.aim(message.aim.position, message.aim.target);
          else client.pointer.receive(message.pointer);
        } catch (error) {
          this.lastError = `pointer: ${error}`;
        }
        return;
      }
      if (typeof message.feedStatus === "string") {
        // Why a picture does not come is only known on the page; this gets it into the log.
        console.log(`[scene stream] ${message.feedStatus.slice(0, 300)}`);
        return;
      }
      if (typeof message.ack === "number" && Number.isFinite(message.ack)) {
        client.ack = message.ack;
        client.inFlightSince = null;
      } else if (message.resync === true) {
        client.ack = null;
        client.inFlightSince = null;
      }
      this.pump(client);
    };
    const drop = () => {
      // A closed view must not leave a drag or hover held in the scene.
      client.pointer?.destroy();
      client.pointer = null;
      this.clients.delete(client);
      this.truncateJournal();
    };
    socket.onclose = drop;
    socket.onerror = drop;
  }

  /** Sends the client what it lacks, if nothing is in flight to it. */
  private pump(client: Client): void {
    if (client.socket.readyState !== WebSocket.OPEN) return;
    if (client.lastPoses !== this.poses) {
      client.socket.send(this.poses);
      client.lastPoses = this.poses;
    }
    if (client.inFlightSince != null) {
      if (performance.now() - client.inFlightSince < ACK_TIMEOUT_MS) return;
      client.ack = null; // lost or stuck: start over from a snapshot
    }
    if (client.ack === this.store.tick) return;
    const delta = (client.ack == null ? null : this.store.changesSince(client.ack)) ??
      this.store.snapshot();
    const bytes = encodeDelta(delta);
    client.socket.send(bytes);
    client.inFlightSince = performance.now();
    this.deltasSent++;
    this.bytesSent += bytes.byteLength;
  }

  /** The journal only has to reach back to the oldest ack; new clients start from a snapshot. */
  private truncateJournal(): void {
    let oldest = this.store.tick;
    for (const client of this.clients) {
      if (client.ack != null) oldest = Math.min(oldest, client.ack);
    }
    this.store.truncateJournal(oldest);
  }

  /** Each mount in its carrying space's frame (anchor⁻¹ · mount), by space. */
  private collectMounts(): Partial<Record<TrackedSpace, number[]>> {
    const out: Partial<Record<TrackedSpace, number[]>> = {};
    const inverse = new THREE.Matrix4();
    for (const { object, anchor, space } of this.mounts) {
      if (!object.parent) continue;
      inverse.copy(anchor.matrixWorld).invert();
      out[space] = inverse.multiply(object.matrixWorld).toArray().map((v) => Math.round(v * 1e6) / 1e6);
    }
    return out;
  }

  /**
   * The exact poses the producer placed anchored items from: the head from the frame, the hands
   * from the scene objects tagged `renderTrackingAnchor` (found again once a second).
   */
  private collectPoses(
    payload: WebXRRaythreeRenderPayload,
    scene: THREE.Object3D | null,
  ): Partial<Record<TrackedSpace, number[]>> {
    const out: Partial<Record<TrackedSpace, number[]>> = {};
    const f = payload.frame;
    if (f.viewerPosition && f.viewerQuaternion) {
      out.viewer = new THREE.Matrix4().compose(
        new THREE.Vector3().fromArray(f.viewerPosition),
        new THREE.Quaternion().fromArray(f.viewerQuaternion),
        new THREE.Vector3(1, 1, 1),
      ).toArray();
    }
    if (scene) {
      const now = performance.now();
      if (now - this.anchorsFoundAt > 1000) {
        this.anchorsFoundAt = now;
        this.anchors = new Map();
        const mounts: THREE.Object3D[] = [];
        scene.traverse((object) => {
          const space = object.userData?.renderTrackingAnchor as RenderAnchorSpace | undefined;
          if (space && space in ANCHOR_SPACE && !this.anchors.has(space)) this.anchors.set(space, object);
          if (object.userData?.wristMenuMount || object.userData?.noticeMount) mounts.push(object);
        });
        this.mounts = [];
        for (const object of mounts) {
          for (let o = object.parent; o; o = o.parent) {
            const space = o.userData?.renderTrackingAnchor as RenderAnchorSpace | undefined;
            const mapped = space ? ANCHOR_SPACE[space] : undefined;
            if (mapped) {
              this.mounts.push({ object, anchor: o, space: mapped });
              break;
            }
          }
        }
      }
      for (const [space, object] of this.anchors) {
        if (space === "head" && out.viewer) continue;
        const mapped = ANCHOR_SPACE[space];
        if (mapped) out[mapped] = object.matrixWorld.toArray();
      }
    }
    return out;
  }
}

let active: SceneStream | null = null;

export function startSceneStream(options: SceneStreamOptions): SceneStreamStatus {
  if (active) {
    if (active.options.port === options.port) return active.status();
    throw new Error(`Scene stream already running on ${active.url}`);
  }
  active = new SceneStream(options);
  return active.status();
}

export async function stopSceneStream(): Promise<void> {
  const stream = active;
  active = null;
  await stream?.stop();
}

export function activeSceneStream(): SceneStream | null {
  return active;
}

export function sceneStreamIsWatched(): boolean {
  return active != null && active.status().clients > 0;
}

/** Started by the environment, once per worker: `PETPLAY_SCENE_STREAM_PORT`. */
export function startSceneStreamFromEnv(): void {
  const port = Number(Deno.env.get("PETPLAY_SCENE_STREAM_PORT"));
  if (!Number.isInteger(port) || port <= 0 || active) return;
  const mediaPort = Number(Deno.env.get("PETPLAY_SCENE_STREAM_MEDIA_PORT"));
  try {
    startSceneStream({
      port,
      hostname: Deno.env.get("PETPLAY_SCENE_STREAM_HOST") || undefined,
      media: Number.isInteger(mediaPort) && mediaPort > 0
        ? { port: mediaPort, host: Deno.env.get("PETPLAY_SCENE_STREAM_MEDIA_HOST") || undefined }
        : undefined,
    });
  } catch (error) {
    console.error(`[scene-stream] could not start on ${port}: ${error}`);
  }
}
