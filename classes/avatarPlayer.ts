/**
 * Plays the parts of an avatar that Unity would run by itself: its own cameras, drawing into render textures every
 * frame (physics, live light), and material sliders. Works for any avatar exported with `tools/bridge.ts sync`; an
 * avatar without cameras costs nothing.
 *
 *   const renderer = new WebXRRaythreeRaylibRenderer();
 *   const player = new AvatarPlayer(renderer);          // once, on the thread that owns the GL context
 *   const target = new AvatarRenderTarget(w, h, 4);     // avatarRenderTarget.ts
 *
 *   // every frame, after the rig has posed the scene (scene.add(preview(snapshot).root)):
 *   const extraction = extractor.extract(scene, camera);
 *   player.renderCameras(extraction, dtSeconds);        // exactly once per frame, before the main view, however many views follow
 *   target.begin();
 *   renderer.renderExtraction(extraction, background, { projectionMatrix, viewMatrix });
 *   const texture = target.end();
 *
 *   // whenever a slider moves; takes effect with the next draw. Colours in sRGB, as in Unity's inspector.
 *   player.setMaterialProperty("*", "_Density", 0.8);   // "*": every material that has the property
 *   player.setMaterialProperty("Strand Hair Material", "_Shine", 0.2);
 *
 *                                                       // From then on it wins over the avatar's animator, until dispose().
 *
 *   player.reset();     // after a new export was loaded: frees programs, meshes and textures. New ones load on first draw,
 *                       // render textures start empty (the hair starts from its modelled pose). Sliders keep their values.
 *   player.dispose();   // the same, for good. renderer.dispose() does it too.
 *
 * The avatar's cameras are parts named "<path>#camera". They draw only while that part is visible: stepAvatar()
 * (session.ts) switches them with the avatar's own animator, and many avatars keep them off until it does.
 *
 * dt is what Unity's unity_DeltaTime and _Time advance by. 0 pauses. Without renderCameras() the main view still draws;
 * the avatar then does what it does for a viewer whose cameras never run.
 * `background` and everything not drawn by avatar programs is sRGB bytes; see avatarRenderTarget.ts.
 */
import * as T from "three";

import type { ExtractionResult } from "../submodules/raythree/src/ir.ts";
import { avatarGl } from "./avatarGl.ts";
import { GL, loadGlFunctions } from "./glFunctions.ts";
import type { DrawContext, LocalMeshPrograms, MeshProgram } from "./localMeshProgram.ts";
import { rlDrawRenderBatchActive } from "./rlglExtras.ts";

/** One scene instance drawn by an avatar program. */
export type AvatarInstance = {
  program: MeshProgram;
  mesh: Parameters<MeshProgram["draw"]>[0];
  world: ArrayLike<number>;
  probes: Float32Array | null;
};
/** What the player needs from the renderer (WebXRRaythreeRaylibRenderer has both). */
export type AvatarScene = {
  /** The avatar programs, made on first use. */
  avatarPrograms(): LocalMeshPrograms;
  /** Uploads what is new and lists the instances that avatar programs draw. */
  avatarInstances(extraction: ExtractionResult): AvatarInstance[];
};

const VERTEX_LIT = 0; // RenderingPath
const FLIP_X = new T.Matrix4().makeScale(-1, 1, 1), FLIP_Y = new T.Matrix4().makeScale(1, -1, 1), FLIP_Z = new T.Matrix4().makeScale(1, 1, -1);

export class AvatarPlayer {
  private readonly gl = loadGlFunctions();
  private readonly x = avatarGl();
  private readonly object = new T.Matrix4();
  private readonly m = new T.Matrix4();
  private readonly frustum = new T.Frustum();
  private readonly box = new T.Box3();
  private readonly sliders = new Map<string, [string, string, number | readonly number[]]>();
  /** Cameras drawn by the last renderCameras() call and how many draws they made. */
  lastFrame: { camera: string; draws: string[] }[] = [];

  constructor(private readonly scene: AvatarScene) {}

  setMaterialProperty(material: string, property: string, value: number | readonly number[]): number {
    this.sliders.set(material + "\0" + property, [material, property, value]);
    return this.scene.avatarPrograms().setMaterialProperty(material, property, value);
  }

  /** Hands near the avatar, as its Contact Receivers with "Write to Shaders" would report them (localMeshProgram.ts). */
  setContacts(...contacts: Parameters<LocalMeshPrograms["setContacts"]>): void {
    this.scene.avatarPrograms().setContacts(...contacts);
  }

  /** What shiny materials reflect; kept until the avatar is loaded anew (localMeshProgram.ts). */
  setSurroundings(...cube: Parameters<LocalMeshPrograms["setSurroundings"]>): void {
    this.scene.avatarPrograms().setSurroundings(...cube);
  }
  /** Main light and ambient for everything the avatar draws. Unity's axes: x mirrored against three.js, direction towards the light, linear colours. */
  setLight(...light: Parameters<LocalMeshPrograms["setLight"]>): void {
    this.scene.avatarPrograms().setLight(...light);
  }

  /**
   * Draws the avatar's cameras into their render textures, in Unity's order, and advances the avatar's clock by dt seconds.
   * `viewer`: where the viewer's eyes are (three.js world), for shaders that sleep at a distance.
   */
  renderCameras(extraction: ExtractionResult, dt: number, viewer?: readonly [number, number, number]): void {
    const instances = this.scene.avatarInstances(extraction);
    this.lastFrame = [];
    if (!instances.length) return;
    const programs = this.scene.avatarPrograms(), { gl, x } = this;
    programs.advance(Math.max(0, dt));
    programs.viewer = viewer ?? null;
    // "*" may have reached fewer materials when it was set than are loaded now
    if (this.loaded !== instances.length) {
      this.loaded = instances.length;
      for (const s of this.sliders.values()) programs.setMaterialProperty(...s);
    }
    const cameras = instances.filter((i) => i.program.spec.camera).sort((a, b) => a.program.spec.camera!.depth - b.program.spec.camera!.depth || a.program.spec.camera!.order - b.program.spec.camera!.order);
    if (!cameras.length) return;
    const drawn = instances.filter((i) => !i.program.spec.camera);
    rlDrawRenderBatchActive();
    const saved = new Int32Array(8), scissor = gl.glIsEnabled(GL.SCISSOR_TEST);
    gl.glGetIntegerv(0x8ca6, saved.subarray(0, 1));
    gl.glGetIntegerv(GL.VIEWPORT, saved.subarray(4, 8));
    gl.glDisable(GL.SCISSOR_TEST);
    x.glClipControl(0x8ca2, 0x935e); // rows from the top, as D3D: avatar shaders address texels that way
    try {
      for (const c of cameras) {
        const cam = c.program.spec.camera!, target = programs.renderTexture(cam.target);
        if (!target) continue;
        const { width: w, height: h } = target;
        x.glBindFramebuffer(0x8d40, target.fbo);
        const [rx, ry, rw, rh] = cam.rect;
        x.glViewport(Math.round(rx * w), Math.round(ry * h), Math.round(rw * w), Math.round(rh * h));
        gl.glDepthMask(1);
        if (cam.clearFlags <= 2) x.glClearNamedFramebufferfv(target.fbo, 0x1800, 0, Float32Array.from(cam.background));
        if (cam.clearFlags <= 3 && target.depth) x.glClearNamedFramebufferfi(target.fbo, 0x84f9, 0, 1, 0);
        // view as Unity makes it, handed over in the scene's axes: draw() mirrors x back
        this.object.fromArray(c.world as number[]).premultiply(FLIP_X);
        const position = new T.Vector3(), rotation = new T.Quaternion(), scale = new T.Vector3();
        this.object.decompose(position, rotation, scale);
        const unityView = new T.Matrix4().compose(position, rotation, new T.Vector3(1, 1, 1)).invert().premultiply(FLIP_Z);
        const aspect = w * rw / (h * rh), view = unityView.clone().multiply(FLIP_X), projection = new T.Matrix4();
        const { near, far } = cam, top = cam.orthographic ? cam.orthographicSize : near * Math.tan(cam.fieldOfView * Math.PI / 360);
        if (cam.orthographic) projection.makeOrthographic(-top * aspect, top * aspect, top, -top, near, far);
        else projection.makePerspective(-top * aspect, top * aspect, top, -top, near, far);
        this.frustum.setFromProjectionMatrix(this.m.multiplyMatrices(projection, unityView));
        projection.premultiply(FLIP_Y);
        const context: DrawContext = { path: cam.renderingPath === VERTEX_LIT ? "vertex" : "forward", flipped: true, encode: target.srgb ? "gpu" : "none" };
        const seen: { i: AvatarInstance; queue: number; depth: number; order: number }[] = [];
        drawn.forEach((i, order) => {
          const s = i.program.spec;
          if (!(cam.cullingMask >>> (s.layer ?? 0) & 1) || !i.program.draws(context.path)) return;
          i.program.objectMatrix(i.world, i.probes, this.object);
          if (s.bounds) {
            const [bx, by, bz, sx, sy, sz] = s.bounds;
            this.box.min.set(bx - sx / 2, by - sy / 2, bz - sz / 2);
            this.box.max.set(bx + sx / 2, by + sy / 2, bz + sz / 2);
            if (!this.frustum.intersectsBox(this.box.applyMatrix4(this.object))) return;
          }
          position.setFromMatrixPosition(this.object).applyMatrix4(unityView);
          seen.push({ i, queue: s.queue ?? 2000, depth: -position.z, order });
        });
        // opaque queues front to back, transparent ones back to front, ties in hierarchy order
        seen.sort((a, b) => a.queue - b.queue || (Math.abs(a.depth - b.depth) < 1e-5 ? 0 : a.queue > 2500 ? b.depth - a.depth : a.depth - b.depth) || a.order - b.order);
        programs.batch(() => {
          for (const { i } of seen) i.program.draw(i.mesh, i.world, view, projection, i.probes, context);
        });
        if (target.mips) x.glGenerateTextureMipmap(target.id);
        this.lastFrame.push({ camera: cam.name, draws: seen.map(({ i }) => i.program.spec.material ?? "?") });
      }
    } finally {
      x.glClipControl(0x8ca1, 0x935e);
      x.glBindFramebuffer(0x8d40, saved[0]);
      x.glViewport(saved[4], saved[5], saved[6], saved[7]);
      if (scissor) gl.glEnable(GL.SCISSOR_TEST);
    }
  }
  private loaded = -1;

  /** The current contents of a camera's render texture, as RGBA floats, first row first. For tests; waits for the GPU. */
  readTarget(camera: string, extraction: ExtractionResult): { width: number; height: number; data: Float32Array<ArrayBuffer> } | null {
    const c = this.scene.avatarInstances(extraction).find((i) => i.program.spec.camera?.name === camera);
    const t = c && this.scene.avatarPrograms().renderTexture(c.program.spec.camera!.target);
    if (!t) return null;
    const data = new Float32Array(t.width * t.height * 4);
    this.x.glGetTextureImage(t.id, 0, 0x1908, 0x1406, data.byteLength, new Uint8Array(data.buffer));
    return { width: t.width, height: t.height, data };
  }

  reset(): void {
    this.scene.avatarPrograms().dispose();
    this.loaded = -1;
  }
  dispose(): void {
    this.reset();
    this.sliders.clear();
  }
}
