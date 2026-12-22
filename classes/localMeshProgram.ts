// Draws meshes with shader programs prepared by petp-avatar-runtime (tools/programs.ts): Unity's shaders, translated to GLSL.
// Local, trusted GL programs only. Scene packets may identify a prepared asset, never supply code, paths or arbitrary
// modules to the render worker. Assets are content-hashed files in ~/.cache/petplay/mesh-programs.
//
// A material's debugLabel "PetPlayGL:<key>" names a Spec. Its passes carry Unity's render state. A spec with a `mesh` is
// drawn from its own buffers (quad patches, 32-bit indices, up to 8 wide UV sets, GPU skinning) instead of the scene's
// geometry, which then only stands in for picking. Cameras and render textures: avatarPlayer.ts.
import * as T from "three";
import { avatarGl, create, FORMATS, linkStages, type Stages } from "./avatarGl.ts";
import { AvatarRenderTarget } from "./avatarRenderTarget.ts";
import { cString, GL, loadGlFunctions } from "./glFunctions.ts";
import { rlDrawRenderBatchActive } from "./rlglExtras.ts";

const CACHE_DIR = (Deno.env.get("HOME") ?? "") + "/.cache/petplay/mesh-programs";
const LIVE_PATCH_PATH = CACHE_DIR + "/live.json";
const KEY = /^[a-f0-9]{64}$/;

function load(key: string) {
  if (!KEY.test(key)) throw Error("Invalid GL asset ID");
  return JSON.parse(Deno.readTextFileSync(CACHE_DIR + "/" + key + ".json"));
}
function loadBytes(key: string): Uint8Array<ArrayBuffer> {
  if (!KEY.test(key)) throw Error("Invalid GL asset ID");
  return Deno.readFileSync(CACHE_DIR + "/" + key + ".bin");
}

/** Unity's render state of a pass (UnityEngine.Rendering enums). */
export type PassState = {
  cull: number;
  zwrite: number;
  ztest: number;
  srcBlend: number;
  dstBlend: number;
  srcBlendAlpha: number;
  dstBlendAlpha: number;
  blendOp: number;
  blendOpAlpha: number;
  colorMask: number;
  alphaToMask: number;
  offsetFactor: number;
  offsetUnits: number;
  stencilRef: number;
  stencilRead: number;
  stencilWrite: number;
  stencilComp: number;
  stencilPass: number;
  stencilFail: number;
  stencilZFail: number;
};

type Pass = Stages & {
  name?: string;
  lightMode?: string;
  state?: PassState;
  /** Samplers written in the shader: texture name -> "linear_clamp". */
  samplers?: Record<string, string>;
  // exports from before version 2
  cull?: number;
  depthWrite?: boolean;
  srcBlend?: number;
  dstBlend?: number;
  srcBlendAlpha?: number;
  dstBlendAlpha?: number;
};

export type MeshSpec = {
  data: string;
  vertexCount: number;
  streams: { location: number; dim: number; offset: number }[];
  indexOffset: number;
  topology: number;
  first: number;
  count: number;
  /** Bones; 0 for a rigid mesh. */
  bones: number;
  /** Blendshapes: vertex numbers of all entries, then position, normal and tangent offsets; [first entry, entries] per shape. */
  shapeData?: string;
  shapes?: [number, number][];
};

type RawMesh = {
  vao: number;
  buffer: number;
  shapes?: { at: Int32Array; offsets: Float32Array[]; ranges: [number, number][]; weights: Float32Array; streams: { k: number; offset: number; dim: number; rest: Float32Array; now: Float32Array }[] };
};

export type CameraSpec = {
  name: string;
  target: string;
  order: number;
  depth: number;
  clearFlags: number;
  background: number[];
  cullingMask: number;
  renderingPath: number;
  orthographic: boolean;
  orthographicSize: number;
  fieldOfView: number;
  near: number;
  far: number;
  rect: number[];
};

export type Spec = {
  version?: number;
  passes: Pass[];
  /** Content key of an image or raw texture, or the name of a Unity default texture. */
  textures: Record<string, string>;
  uniforms: Record<string, number[]>;
  ambientSH?: number[];
  // version 2
  material?: string;
  /** Properties that are colours: set from sRGB values. */
  colors?: string[];
  queue?: number;
  layer?: number;
  /** Object-space centre and size. */
  bounds?: number[];
  mesh?: MeshSpec;
  camera?: CameraSpec;
  environment?: { specCube?: string; specHDR?: number[]; lightDirection?: number[]; lightColor?: number[] };
};

type LivePatch = {
  light?: { direction?: number[]; color?: number[]; ambientSH?: number[] };
  uniforms?: Record<string, Record<string, number[]>>;
};

type Mesh = { vaoId: number; indices: unknown; triangleCount: number };

/** What a draw is for. The main view by default; avatarPlayer.ts makes one per avatar camera. */
export type DrawContext = {
  /** Unity's rendering path: which LightModes draw. */
  path: "forward" | "vertex";
  /** Rows counted from the top, as D3D does for render textures: the caller flipped the projection and the clip control. */
  flipped: boolean;
  /** An sRGB target encodes; a plain one takes values as they are. "shader": the target holds encoded bytes but is not sRGB. */
  encode: "gpu" | "shader" | "none";
};
export type MeshProgram = {
  readonly spec: Spec;
  /** Whether a camera of that rendering path draws any of its passes. */
  draws(path: DrawContext["path"]): boolean;
  draw(mesh: Mesh, world: ArrayLike<number>, view: T.Matrix4, projection: T.Matrix4, probes?: Float32Array | null, context?: DrawContext): void;
  /** Object-to-world in Unity's (mirrored) world. */
  objectMatrix(world: ArrayLike<number>, probes: Float32Array | null | undefined, out: T.Matrix4): T.Matrix4;
};

/** Multi-bind arguments; more units than any GL has. */
const textureIds = new Uint32Array(192), samplerIds = new Uint32Array(192), none = new Uint32Array(192);

const defaults: Record<string, number[]> = {
  white: [255, 255, 255, 255],
  black: [0, 0, 0, 0],
  gray: [128, 128, 128, 255],
  grey: [128, 128, 128, 255],
  bump: [128, 128, 255, 128],
  red: [255, 0, 0, 255],
  blue: [0, 0, 255, 255],
};
const linearDefaults = new Set(["bump"]);
const unityBlend = [0, 1, 0x0306, 0x0300, 0x0307, 0x0302, 0x0301, 0x0304, 0x0305, 0x0308, 0x0303];
const blendOps = [0x8006, 0x800a, 0x800b, 0x8007, 0x8008];
const stencilOps = [0x1e00, 0, 0x1e01, 0x1e02, 0x1e03, 0x150a, 0x8507, 0x8508];
const wrapModes = [0x2901, 0x812f, 0x8370, 0x8743];
const topologies: Record<number, number> = { 0: 4, 2: 0x000e, 3: 1, 4: 3, 5: 0 };
/** GLSL sampler types and the texture target each reads. */
const samplerTargets: Record<number, number> = {
  0x8b5e: 0x0de1,
  0x8b5f: 0x806f,
  0x8b60: 0x8513,
  0x8b62: 0x0de1,
  0x8dc1: 0x8c1a,
  0x8dc4: 0x8c1a,
  0x8dca: 0x0de1,
  0x8dcb: 0x806f,
  0x8dcf: 0x8c1a,
  0x8dd2: 0x0de1,
  0x8dc5: 0x8513,
  0x900c: 0x9009,
};
const DEFAULT_DIR: readonly [number, number, number] = [0.321394, 0.766044, -0.55667];
const DEFAULT_LIGHT: readonly [number, number, number] = [1, 0.905, 0.672];
const FLIP = new T.Matrix4().makeScale(-1, 1, 1);
const MAIN: DrawContext = { path: "forward", flipped: false, encode: "shader" };
/** As Unity converts a material colour: a plain 2.2 power above 1. */
const linear = (c: number) => c <= .04045 ? c / 12.92 : c < 1 ? ((c + .055) / 1.055) ** 2.4 : c ** 2.2;

function shUniforms(sh?: number[]): Record<string, number[]> {
  const ok = sh?.length === 28;
  return {
    unity_SHAr: ok ? sh.slice(0, 4) : [0, 0, 0, 0.21],
    unity_SHAg: ok ? sh.slice(4, 8) : [0, 0, 0, 0.23],
    unity_SHAb: ok ? sh.slice(8, 12) : [0, 0, 0, 0.26],
    unity_SHBr: ok ? sh.slice(12, 16) : [0, 0, 0, 0],
    unity_SHBg: ok ? sh.slice(16, 20) : [0, 0, 0, 0],
    unity_SHBb: ok ? sh.slice(20, 24) : [0, 0, 0, 0],
    unity_SHC: ok ? sh.slice(24, 28) : [0, 0, 0, 1],
  };
}

/** Constants Unity sets for every shader (linear colour space, no fog, no shadows, no lightmaps). */
const CONSTANTS: Record<string, number[]> = {
  unity_WorldTransformParams: [0, 0, 0, 1],
  unity_ColorSpaceGrey: [.21404114, .21404114, .21404114, .5],
  unity_ColorSpaceDouble: [4.59479380, 4.59479380, 4.59479380, 2],
  unity_ColorSpaceDielectricSpec: [.04, .04, .04, .96],
  unity_ColorSpaceLuminance: [.0396819152, .458021790, .00609653955, 1],
  unity_SpecCube0_BoxMax: [1, 1, 1, 0],
  // w: how much of the first probe against a second one, which there never is.
  unity_SpecCube0_BoxMin: [-1, -1, -1, 1],
  unity_SpecCube0_HDR: [1, 1, 0, 0],
  _LightShadowData: [1, 0, 0, 0],
  unity_OcclusionMaskSelector: [1, 0, 0, 0],
  unity_ProbesOcclusion: [1, 1, 1, 1],
};

type Slot = { loc: number; type: number; size: number };
type BoundTexture = { target: number; id: number };
export type RenderTexture = { key: string; id: number; fbo: number; width: number; height: number; srgb: boolean; mips: boolean; depth: number };

export class LocalMeshPrograms {
  private readonly gl = loadGlFunctions();
  private readonly ext = avatarGl();
  private readonly textures = new Map<string, BoundTexture>();
  private readonly renderTextures = new Map<string, RenderTexture>();
  private readonly meshes = new Map<string, RawMesh>();
  private readonly samplers = new Map<string, number>();
  private readonly programs = new Set<number>();
  private readonly buffers: number[] = [];
  private readonly cache = new Map<string, MeshProgram | null>();
  private readonly specs = new Map<string, Spec>();
  private readonly scratch = new Int32Array(4);
  private zeroBlock = 0;
  private readonly light = {
    direction: DEFAULT_DIR as readonly number[],
    color: DEFAULT_LIGHT as readonly number[],
    ambientSH: undefined as number[] | undefined,
    set: false,
  };
  private readonly uniformOverrides = new Map<string, Record<string, number[]>>();
  private readonly materialOverrides = new Map<string, Record<string, number[]>>();
  private overrideRev = 0;
  private lastPollMs = 0;
  private lastLiveStamp = "";
  /** Seconds, as Unity's _Time.y. Follows the wall clock until advance() is called, then only that. */
  private time: number | null = null;
  private deltaTime = 1 / 60;
  /** Where the viewer's eyes are, three.js world; null leaves VRChat's camera globals at zero. */
  viewer: readonly [number, number, number] | null = null;
  /** Read light and uniform overrides from live.json (tools/bridge.ts light, mat). Off for comparisons. */
  followLivePatch = true;
  readonly missing = new Set<string>();

  /** One frame further. Everything drawn until the next call sees this time. */
  advance(dt: number) {
    this.time = (this.time ?? 10) + dt;
    this.deltaTime = dt;
  }

  setLight(direction: readonly [number, number, number], color: readonly [number, number, number], ambientSH?: number[]) {
    Object.assign(this.light, { direction, color, ambientSH: ambientSH?.length === 28 ? ambientSH : undefined, set: true });
    this.overrideRev++;
  }

  private surroundings = 0;
  /**
   * What shiny materials reflect (unity_SpecCube0) in place of what the export's scene had around it; null goes back to that.
   * `mips`: linear RGBA floats, level by level, the faces in the order +X -X +Y -Y +Z -Z in Unity's axes.
   */
  setSurroundings(cube: { size: number; mips: readonly Float32Array[] } | null) {
    const x = this.ext;
    if (this.surroundings) this.gl.glDeleteTextures(1, new Uint32Array([this.surroundings]));
    this.surroundings = 0;
    this.overrideRev++;
    if (!cube) return;
    const id = this.surroundings = create((n, o) => x.glCreateTextures(0x8513, n, o));
    x.glTextureStorage2D(id, cube.mips.length, 0x881a, cube.size, cube.size);
    cube.mips.forEach((data, level) => x.glTextureSubImage3D(id, level, 0, 0, 0, cube.size >> level, cube.size >> level, 6, GL.RGBA, 0x1406, new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength)));
    this.sample(id, { filter: 2, wrapU: 1, wrapV: 1, wrapW: 1 }, true);
  }

  patchUniforms(key: string, uniforms: Record<string, number[]>) {
    this.uniformOverrides.set(key, { ...this.uniformOverrides.get(key), ...uniforms });
    this.overrideRev++;
  }

  /** Sets a property on every loaded material of that name ("*": every one that has it). Colours are given in sRGB, as in Unity. Returns how many have it. */
  setMaterialProperty(material: string, property: string, value: number | readonly number[]): number {
    const v = typeof value === "number" ? [value] : [...value];
    let count = 0;
    const names = new Set<string>();
    let color = false;
    for (const s of this.specs.values()) {
      if (s.material == null || (material !== "*" && s.material !== material) || !(property in s.uniforms)) continue;
      names.add(s.material);
      color ||= s.colors?.includes(property) === true;
      count++;
    }
    const stored = color ? v.map((c, i) => i < 3 ? linear(c) : c) : v;
    // Kept for a material that is not loaded yet as well: the call may come before its first draw.
    for (const n of names.size ? names : material === "*" ? [] : [material]) {
      this.materialOverrides.set(n, { ...this.materialOverrides.get(n), [property]: stored });
    }
    this.overrideRev++;
    return count;
  }

  private readonly contacts = new Map<string, { transforms: Float32Array; data: Float32Array }>();
  private contactRev = 0;
  /**
   * What a VRC Contact Receiver with "Write to Shaders" puts into materials, for every program that reads `parameter`: up to eight
   * colliders, the nearest first, each with its world matrix (Unity's axes, by columns, the collider along Y) and who it belongs to.
   */
  setContacts(parameter: string, colliders: readonly { matrix: ArrayLike<number>; owner: number }[]): void {
    const near = colliders.slice(0, 8), known = this.contacts.get(parameter);
    if (!near.length && !known) return;
    const transforms = new Float32Array(9 * 16), data = new Float32Array(9 * 4), ints = new Int32Array(data.buffer);
    for (let i = 0; i < 9; i++) for (const d of [0, 5, 10, 15]) transforms[i * 16 + d] = 1;
    near.forEach(({ matrix, owner }, i) => {
      transforms.set(Array.from(matrix), i * 16);
      ints[i * 4] = owner;
    });
    ints[8 * 4 + 1] = near.length; // the last entry is the receiver itself, and how many it feels
    this.contacts.set(parameter, { transforms, data });
    this.contactRev++;
  }
  private applyContacts(p: ReturnType<LocalMeshPrograms["compile"]>) {
    if (p.contactRev === this.contactRev) return;
    p.contactRev = this.contactRev;
    for (const [name, { transforms, data }] of this.contacts) {
      const t = p.slots.get(`hlslcc_mtx4x4_VRChatContact_Transforms_${name}`), d = p.slots.get(`_VRChatContact_Data_${name}`);
      if (t) this.setUniform(t, transforms);
      if (d) this.setUniform(d, data);
    }
  }

  private pollLivePatch() {
    const now = performance.now();
    if (!this.followLivePatch || now - this.lastPollMs < 40) return;
    this.lastPollMs = now;
    let patch: LivePatch = {};
    try {
      const st = Deno.statSync(LIVE_PATCH_PATH);
      const stamp = `${st.mtime?.getTime() ?? 0}:${st.size}`;
      if (stamp === this.lastLiveStamp) return;
      this.lastLiveStamp = stamp;
      patch = JSON.parse(Deno.readTextFileSync(LIVE_PATCH_PATH));
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound) || this.lastLiveStamp === "") return;
      this.lastLiveStamp = "";
    }
    const l = patch.light;
    Object.assign(this.light, {
      direction: l?.direction?.length === 3 ? l.direction : DEFAULT_DIR,
      color: l?.color?.length === 3 ? l.color : DEFAULT_LIGHT,
      ambientSH: l?.ambientSH?.length === 28 ? l.ambientSH : undefined,
      set: l != null,
    });
    this.uniformOverrides.clear();
    for (const [k, v] of Object.entries(patch.uniforms ?? {})) if (KEY.test(k) && v && typeof v === "object") this.uniformOverrides.set(k, v);
    this.overrideRev++;
  }

  private setUniform({ loc, type, size }: Slot, v: ArrayLike<number>) {
    const gl = this.gl, x = this.ext;
    const dim = type === GL.FLOAT ? 1 : type === 0x8b50 ? 2 : type === 0x8b51 ? 3 : type === 0x8b52 ? 4 : 0;
    if (dim) {
      const n = Math.min(size, Math.max(1, Math.floor(v.length / dim))), a = new Float32Array(n * dim);
      for (let i = 0; i < a.length && i < v.length; i++) a[i] = v[i];
      (dim === 1 ? x.glUniform1fv : dim === 2 ? x.glUniform2fv : dim === 3 ? x.glUniform3fv : x.glUniform4fv)(loc, n, a);
    } else if (type === GL.UNSIGNED_INT) x.glUniform1ui(loc, v[0]);
    else if (type === 0x1404 || type === 0x8b56) gl.glUniform1i(loc, v[0]);
    else if (type === 0x8b5c) x.glUniformMatrix4fv(loc, 1, 0, Float32Array.from(v));
  }

  private get(key: number) {
    this.gl.glGetIntegerv(key, this.scratch);
    return this.scratch[0];
  }

  // ---- textures

  private sample(id: number, t: { filter?: number; wrapU?: number; wrapV?: number; wrapW?: number; aniso?: number }, mips: boolean) {
    const x = this.ext, f = t.filter ?? 1;
    x.glTextureParameteri(id, 0x2801, f === 0 ? (mips ? 0x2700 : 0x2600) : mips ? (f === 2 ? 0x2703 : 0x2701) : 0x2601);
    x.glTextureParameteri(id, 0x2800, f === 0 ? 0x2600 : 0x2601);
    [t.wrapU, t.wrapV, t.wrapW].forEach((w, i) => x.glTextureParameteri(id, [0x2802, 0x2803, 0x8072][i], wrapModes[w ?? 0] ?? 0x2901));
    if (mips && f > 0 && (t.aniso ?? 1) > 1) x.glTextureParameterf(id, 0x84fe, Math.min(16, t.aniso!));
  }

  private texture(key: string): BoundTexture {
    const cached = this.textures.get(key);
    if (cached) return cached;
    const gl = this.gl, x = this.ext;
    gl.glPixelStorei(GL.UNPACK_ALIGNMENT, 1);
    let made: BoundTexture;
    try {
      const im = KEY.test(key) ? load(key) : null;
      if (im?.raw) made = this.rawTexture(key, im);
      else {
        const w = im?.width ?? 1, h = im?.height ?? 1, mips = im ? im.mips !== false : false;
        const pixels = im ? Uint8Array.fromBase64(im.rgba) : Uint8Array.from(defaults[key] ?? defaults[key === "" ? "gray" : "white"]);
        if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || w > 16384 || h > 16384 || pixels.length !== w * h * 4) throw Error("Bad GL image");
        const srgb = im ? im.srgb !== false : !linearDefaults.has(key), id = create((n, o) => x.glCreateTextures(0x0de1, n, o));
        x.glTextureStorage2D(id, mips ? 1 + Math.floor(Math.log2(Math.max(w, h))) : 1, srgb ? 0x8c43 : 0x8058, w, h);
        x.glTextureSubImage2D(id, 0, 0, 0, w, h, GL.RGBA, 0x1401, pixels);
        if (mips) x.glGenerateTextureMipmap(id);
        this.sample(id, im ?? {}, mips);
        made = { target: 0x0de1, id };
      }
    } finally {
      gl.glPixelStorei(GL.UNPACK_ALIGNMENT, 4);
    }
    this.textures.set(key, made);
    return made;
  }

  private rawTexture(key: string, t: { name?: string; depthBits?: number; filter?: number; wrapU?: number; wrapV?: number; wrapW?: number; aniso?: number; dim: string; format: string; data?: string; width: number; height: number; depth: number; mips: number; autoMips: boolean; srgb: boolean }): BoundTexture {
    const x = this.ext, f = FORMATS[t.format];
    if (!f) throw Error("No GL format for " + t.format);
    const [internal, format, type, bytes] = f, { width: w, height: h } = t, full = 1 + Math.floor(Math.log2(Math.max(w, h)));
    if (t.dim === "RT") {
      const id = create((n, o) => x.glCreateTextures(0x0de1, n, o));
      x.glTextureStorage2D(id, t.autoMips ? full : 1, internal, w, h);
      this.sample(id, t, t.autoMips);
      const fbo = create(x.glCreateFramebuffers);
      x.glNamedFramebufferTexture(fbo, 0x8ce0, id, 0);
      const depthBits = Number(t.depthBits ?? 0);
      let depth = 0;
      if (depthBits > 0) {
        depth = create(x.glCreateRenderbuffers);
        x.glNamedRenderbufferStorageMultisample(depth, 0, 0x8cad, w, h);
        x.glNamedFramebufferRenderbuffer(fbo, 0x821a, 0x8d41, depth);
      }
      if (x.glCheckNamedFramebufferStatus(fbo, 0x8d40) !== 0x8cd5) throw Error(`Render texture ${t.name} (${t.format}) cannot be drawn into`);
      x.glClearNamedFramebufferfv(fbo, 0x1800, 0, new Float32Array(4));
      this.renderTextures.set(key, { key, id, fbo, width: w, height: h, srgb: t.format.endsWith("SRGB"), mips: t.autoMips, depth });
      return { target: 0x0de1, id };
    }
    const data = loadBytes(t.data!);
    if (t.dim === "Cube") {
      const id = create((n, o) => x.glCreateTextures(0x8513, n, o));
      x.glTextureStorage2D(id, t.mips, internal, w, h);
      for (let m = 0, at = 0; m < t.mips; m++) {
        const s = Math.max(1, w >> m), size = s * s * bytes;
        for (let face = 0; face < 6; face++, at += size) x.glTextureSubImage3D(id, m, 0, 0, face, s, s, 1, format, type, data.subarray(at, at + size));
      }
      this.sample(id, { filter: t.mips > 1 ? 2 : 1, wrapU: 1, wrapV: 1, wrapW: 1 }, t.mips > 1);
      return { target: 0x8513, id };
    }
    if (data.length < w * h * t.depth * bytes) throw Error("Bad raw texture " + t.name);
    if (t.dim === "3D") {
      const id = create((n, o) => x.glCreateTextures(0x806f, n, o));
      x.glTextureStorage3D(id, 1, internal, w, h, t.depth);
      x.glTextureSubImage3D(id, 0, 0, 0, 0, w, h, t.depth, format, type, data);
      this.sample(id, t, false);
      return { target: 0x806f, id };
    }
    const id = create((n, o) => x.glCreateTextures(0x0de1, n, o));
    x.glTextureStorage2D(id, t.autoMips ? full : 1, internal, w, h);
    x.glTextureSubImage2D(id, 0, 0, 0, w, h, format, type, data);
    if (t.autoMips) x.glGenerateTextureMipmap(id);
    this.sample(id, t, t.autoMips);
    return { target: 0x0de1, id };
  }

  /** The render texture behind a content key, made on first use. It keeps its contents from frame to frame. */
  renderTexture(key: string): RenderTexture | null {
    try {
      this.texture(key);
    } catch (e) {
      if (!this.missing.has(key)) console.error("[mesh-program] render texture", String(e));
      this.missing.add(key);
    }
    return this.renderTextures.get(key) ?? null;
  }

  private inlineSampler(name: string): number {
    const cached = this.samplers.get(name);
    if (cached) return cached;
    const s = create(this.ext.glCreateSamplers), f = name.includes("point") ? 0x2600 : 0x2601, w = name.includes("clamp") ? 0x812f : name.includes("mirror") ? 0x8370 : 0x2901;
    for (const [k, v] of [[0x2800, f], [0x2801, f === 0x2600 ? 0x2700 : name.includes("trilinear") ? 0x2703 : 0x2701], [0x2802, w], [0x2803, w], [0x8072, w]]) this.ext.glSamplerParameteri(s, k, v);
    this.samplers.set(name, s);
    return s;
  }

  // ---- meshes

  private mesh(m: MeshSpec): RawMesh {
    const id = m.data;
    const cached = this.meshes.get(id);
    if (cached) return cached;
    const x = this.ext, data = loadBytes(m.data), buffer = create(x.glCreateBuffers), vao = create(x.glCreateVertexArrays);
    x.glNamedBufferStorage(buffer, BigInt(data.length), data, m.shapeData ? 0x100 : 0); // GL_DYNAMIC_STORAGE_BIT
    m.streams.forEach((s, i) => {
      x.glVertexArrayVertexBuffer(vao, i, buffer, BigInt(s.offset), s.dim * 4);
      x.glEnableVertexArrayAttrib(vao, s.location);
      x.glVertexArrayAttribFormat(vao, s.location, s.dim, GL.FLOAT, 0, 0);
      x.glVertexArrayAttribBinding(vao, s.location, i);
    });
    x.glVertexArrayElementBuffer(vao, buffer);
    const made: RawMesh = { vao, buffer };
    if (m.shapeData && m.shapes) {
      const all = loadBytes(m.shapeData), n = all.byteLength / 40, floats = (from: number, count: number, b: Uint8Array) => new Float32Array(b.slice(from, from + count * 4).buffer);
      made.shapes = {
        at: new Int32Array(all.slice(0, n * 4).buffer), offsets: [0, 1, 2].map((k) => floats(n * 4 + k * n * 12, n * 3, all)), ranges: m.shapes, weights: new Float32Array(m.shapes.length),
        streams: [0, 1, 2].flatMap((location) => {
          const s = m.streams.find((x) => x.location === location);
          return s ? [{ k: location, offset: s.offset, dim: s.dim, rest: floats(s.offset, m.vertexCount * s.dim, data), now: new Float32Array(m.vertexCount * s.dim) }] : [];
        }),
      };
    }
    this.meshes.set(id, made);
    return made;
  }

  /** Moves a mesh's vertices to its blendshape weights, read off the probes behind the bones' (MeshSpec.shapes). Does nothing while they stay. */
  private morph(mesh: RawMesh, m: MeshSpec, probes: Float32Array) {
    const s = mesh.shapes;
    if (!s) return;
    const o = m.bones * 12, axis = [0, 1, 2].map((k) => probes[o + 3 + k] - probes[o + k]), size = axis[0] ** 2 + axis[1] ** 2 + axis[2] ** 2;
    if (!(size > 0)) return;
    let changed = false;
    const weights = s.weights.map((old, i) => {
      const p = o + 12 + i * 3, w = ((probes[p] - probes[o]) * axis[0] + (probes[p + 1] - probes[o + 1]) * axis[1] + (probes[p + 2] - probes[o + 2]) * axis[2]) / size;
      const now = Math.abs(w) < 2e-4 ? 0 : w;
      if (Math.abs(now - old) < 2e-4 && (now !== 0 || old === 0)) return old;
      changed = true;
      return now;
    });
    if (!changed) return;
    s.weights = weights;
    for (const { k, offset, dim, rest, now } of s.streams) {
      now.set(rest);
      const d = s.offsets[k];
      s.ranges.forEach(([first, count], i) => {
        const w = weights[i];
        if (w) {
          for (let e = first; e < first + count; e++) {
            const v = s.at[e] * dim;
            now[v] += d[e * 3] * w;
            now[v + 1] += d[e * 3 + 1] * w;
            now[v + 2] += d[e * 3 + 2] * w;
          }
        }
      });
      this.ext.glNamedBufferSubData(mesh.buffer, BigInt(offset), BigInt(now.byteLength), now as Float32Array<ArrayBuffer>);
    }
  }

  // ---- programs

  private state(p: Pass): PassState {
    if (p.state) return p.state;
    const s = p.srcBlend ?? 1, d = p.dstBlend ?? 0;
    return {
      cull: p.cull ?? 2, zwrite: p.depthWrite === false ? 0 : 1, ztest: 4, srcBlend: s, dstBlend: d, srcBlendAlpha: p.srcBlendAlpha ?? s, dstBlendAlpha: p.dstBlendAlpha ?? d,
      blendOp: 0, blendOpAlpha: 0, colorMask: 15, alphaToMask: 0, offsetFactor: 0, offsetUnits: 0, stencilRef: 0, stencilRead: 255, stencilWrite: 255, stencilComp: 8, stencilPass: 0, stencilFail: 0, stencilZFail: 0,
    };
  }

  private compile(key: string, spec: Spec, pass: Pass) {
    const gl = this.gl, x = this.ext;
    // Programs from before version 2 always encoded; make that depend on the target like the newer ones do.
    const fragment = pass.fragment.includes("ppEncode") ? pass.fragment : pass.fragment
      .replace("void unityMain()", "uniform int ppEncode;\nvoid unityMain()")
      .replace(/(\n\s*unityMain\(\);)/, "$1\n if(ppEncode==0)return;");
    const program = linkStages(gl, { ...pass, fragment });
    this.programs.add(program);
    gl.glUseProgram(program);
    const units: { target: number; id: number; sampler: number; name: string }[] = [], slots = new Map<string, Slot>();
    const count = new Int32Array(1), nameBytes = new Uint8Array(512), len = new Int32Array(1), size = new Int32Array(1), kind = new Uint32Array(1);
    const textures: Record<string, string> = { ...spec.textures };
    if (spec.environment?.specCube) textures.unity_SpecCube0 = spec.environment.specCube;
    gl.glGetProgramiv(program, 0x8b86, count);
    for (let i = 0; i < count[0]; i++) {
      x.glGetActiveUniform(program, i, 512, len, size, kind, nameBytes);
      const name = new TextDecoder().decode(nameBytes.subarray(0, len[0])).replace(/\[0\]$/, ""), l = gl.glGetUniformLocation(program, cString(name));
      if (l < 0) continue;
      const target = samplerTargets[kind[0]];
      if (target === undefined) {
        slots.set(name, { loc: l, type: kind[0], size: size[0] });
        continue;
      }
      gl.glUniform1i(l, units.length);
      let id = 0;
      const wanted = textures[name];
      if (wanted !== undefined || target === 0x0de1 && kind[0] === 0x8b5e) {
        try {
          const t = this.texture(wanted ?? "white");
          if (t.target === target) id = t.id;
        } catch (e) {
          console.error("[mesh-program]", key.slice(0, 8), name, String(e));
        }
      }
      units.push({ target, id, sampler: pass.samplers?.[name] ? this.inlineSampler(pass.samplers[name]) : 0, name });
    }
    // Blocks nobody fills (world light volumes) read zeros. Ours holds the bones.
    gl.glGetProgramiv(program, 0x8a36, count);
    let bones = 0;
    for (let i = 0; i < count[0]; i++) {
      x.glGetActiveUniformBlockName(program, i, 512, len, nameBytes);
      const ours = new TextDecoder().decode(nameBytes.subarray(0, len[0])) === "PPBones";
      if (ours) {
        bones = create(x.glCreateBuffers);
        x.glNamedBufferStorage(bones, BigInt(spec.mesh!.bones * 48), new Uint8Array(spec.mesh!.bones * 48), 0x100);
        this.buffers.push(bones);
      } else if (!this.zeroBlock) {
        this.zeroBlock = create(x.glCreateBuffers);
        x.glNamedBufferStorage(this.zeroBlock, 65536n, new Uint8Array(65536), 0);
      }
      x.glUniformBlockBinding(program, i, ours ? 1 : 0);
    }
    for (const [name, v] of Object.entries({ ...CONSTANTS, ...(spec.environment?.specHDR ? { unity_SpecCube0_HDR: spec.environment.specHDR } : {}), ...spec.uniforms })) {
      const s = slots.get(name);
      if (s) this.setUniform(s, v);
    }
    const lightMode = (pass.lightMode ?? "ForwardBase").toLowerCase();
    return {
      program, units, slots, bones, state: this.state(pass),
      forward: lightMode === "forwardbase" || lightMode === "" || lightMode === "always",
      vertex: lightMode === "vertex" || lightMode === "" || lightMode === "always",
      tessellated: pass.hull !== undefined,
      appliedRev: -1,
      contactRev: 0,
      overridden: [] as string[],
    };
  }

  private applyOverrides(key: string, spec: Spec, p: ReturnType<LocalMeshPrograms["compile"]>) {
    if (p.appliedRev === this.overrideRev) return;
    p.appliedRev = this.overrideRev;
    const sh = this.light.ambientSH ?? spec.ambientSH;
    const set = (k: string, v?: ArrayLike<number>) => {
      const s = p.slots.get(k);
      if (s && v) this.setUniform(s, v);
    };
    for (const [k, v] of Object.entries(shUniforms(sh))) set(k, v);
    const e = this.light.set ? undefined : spec.environment, dir = e?.lightDirection ?? this.light.direction, color = e?.lightColor ?? this.light.color;
    set("unity_SpecCube0_HDR", this.surroundings ? [1, 1, 0, 0] : spec.environment?.specHDR ?? CONSTANTS.unity_SpecCube0_HDR);
    set("ppLightDir", dir);
    set("ppLightColor", color);
    set("_WorldSpaceLightPos0", [dir[0], dir[1], dir[2], 0]);
    set("_LightColor0", [color[0], color[1], color[2], 1]);
    // what the host sets by name wins over the animator's values
    const ov = { ...this.uniformOverrides.get(key), ...(spec.material != null ? this.materialOverrides.get(spec.material) : undefined) };
    for (const k of p.overridden) if (!(k in ov)) set(k, spec.uniforms[k]);
    p.overridden = Object.keys(ov);
    for (const [k, v] of Object.entries(ov)) if (Array.isArray(v)) set(k, v);
  }

  /** The program behind a key, compiled on first use. Null if nothing of it can be drawn. */
  resolve(key: string): MeshProgram | null {
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    let made: MeshProgram | null = null;
    try {
      const spec = load(key) as Spec;
      made = this.build(key, spec);
      this.specs.set(key, spec);
    } catch (e) {
      console.error("[mesh-program]", key.slice(0, 8), String(e));
    }
    this.cache.set(key, made);
    return made;
  }

  private build(key: string, spec: Spec): MeshProgram {
    const gl = this.gl, x = this.ext, get = (k: number) => this.get(k);
    const previous = get(GL.CURRENT_PROGRAM), passes: ReturnType<LocalMeshPrograms["compile"]>[] = [], failures: string[] = [];
    for (const p of spec.passes) {
      try {
        passes.push(this.compile(key, spec, p));
      } catch (e) {
        failures.push(`${p.name ?? "pass"}: ${e instanceof Error ? e.message : e}`);
      }
    }
    gl.glUseProgram(previous);
    for (const f of failures) console.error("[mesh-program]", key.slice(0, 8), spec.material ?? "", f);
    if (spec.passes.length && !passes.length) throw Error("no pass can be drawn");
    const raw = spec.mesh ? this.mesh(spec.mesh) : null, m = spec.mesh;
    if (passes.length) console.info("[mesh-program]", key.slice(0, 8), spec.material ?? "", passes.length, "passes");
    const object = new T.Matrix4(), inverse = new T.Matrix4(), matV = new T.Matrix4(), matVP = new T.Matrix4(), invV = new T.Matrix4(), root = new T.Matrix4(), mvp = new T.Matrix4();
    const boneData = m?.bones ? new Float32Array(m.bones * 12) : null, bone = new T.Matrix4();
    const probe = (p: Float32Array, i: number, out: T.Matrix4) => {
      const o = i * 12, a = p[o], b = p[o + 1], c = p[o + 2];
      return out.set(
        p[o + 3] - a, p[o + 6] - a, p[o + 9] - a, a,
        p[o + 4] - b, p[o + 7] - b, p[o + 10] - b, b,
        p[o + 5] - c, p[o + 8] - c, p[o + 11] - c, c,
        0, 0, 0, 1,
      );
    };
    const objectMatrix = (world: ArrayLike<number>, probes: Float32Array | null | undefined, out: T.Matrix4) => {
      out.fromArray(world).premultiply(FLIP);
      return m?.bones && probes ? out.multiply(probe(probes, m.bones, bone)) : out;
    };
    const draw: MeshProgram["draw"] = (mesh, world, view, projection, probes, context) => {
      if (!passes.length) return;
      this.pollLivePatch();
      const target = AvatarRenderTarget.current, c = context ?? (target ? { ...MAIN, encode: "gpu" as const } : MAIN);
      const usable = passes.filter((p) => c.path === "forward" ? p.forward : p.vertex);
      if (!usable.length) return;
      if (m?.bones && !probes) {
        if (!this.missing.has(key)) console.error("[mesh-program]", key.slice(0, 8), spec.material, "is skinned but its scene geometry carries no bones");
        this.missing.add(key);
        return;
      }
      rlDrawRenderBatchActive();
      if (raw?.shapes) this.morph(raw, m!, probes!);
      // --- what Unity's globals are for this object and camera
      objectMatrix(world, probes, object);
      inverse.copy(object).invert();
      matV.multiplyMatrices(view, FLIP);
      invV.copy(matV).invert();
      matVP.multiplyMatrices(projection, matV);
      gl.glGetIntegerv(GL.VIEWPORT, this.scratch);
      const w = this.scratch[2], h = this.scratch[3], pe = projection.elements, ortho = Math.abs(pe[15]) > .5;
      const near = ortho ? (pe[14] + 1) / pe[10] : pe[14] / (pe[10] - 1), far = ortho ? (pe[14] - 1) / pe[10] : pe[14] / (pe[10] + 1);
      const t = this.time ?? performance.now() / 1000, dt = this.deltaTime, eye = this.viewer;
      const globals: Record<string, ArrayLike<number>> = {
        hlslcc_mtx4x4unity_ObjectToWorld: object.elements,
        hlslcc_mtx4x4unity_WorldToObject: inverse.elements,
        hlslcc_mtx4x4unity_MatrixV: matV.elements,
        hlslcc_mtx4x4unity_MatrixInvV: invV.elements,
        hlslcc_mtx4x4unity_MatrixVP: matVP.elements,
        hlslcc_mtx4x4glstate_matrix_projection: pe,
        hlslcc_mtx4x4unity_CameraProjection: pe,
        hlslcc_mtx4x4unity_WorldToCamera: matV.elements,
        hlslcc_mtx4x4unity_CameraToWorld: invV.elements,
        _WorldSpaceCameraPos: invV.elements.slice(12, 15),
        _ProjectionParams: [c.flipped ? -1 : 1, near, far, 1 / far],
        _ScreenParams: [w, h, 1 + 1 / w, 1 + 1 / h],
        _ZBufferParams: [1 - far / near, far / near, (1 - far / near) / far, 1 / near],
        unity_OrthoParams: [1 / Math.abs(pe[0]), 1 / Math.abs(pe[5]), 0, ortho ? 1 : 0],
        _Time: [t / 20, t, t * 2, t * 3],
        _SinTime: [t / 8, t / 4, t / 2, t].map(Math.sin),
        _CosTime: [t / 8, t / 4, t / 2, t].map(Math.cos),
        unity_DeltaTime: [dt, 1 / Math.max(dt, 1e-6), dt, 1 / Math.max(dt, 1e-6)],
        ppEncode: [c.encode === "shader" ? 1 : 0],
        // before version 2
        ppWorld: world,
        ppView: view.elements,
        ppProjection: pe,
      };
      if (eye) globals._VRChatScreenCameraPos = [-eye[0], eye[1], eye[2]];
      if (boneData) {
        root.fromArray(world).premultiply(FLIP).premultiply(inverse); // root space -> object space
        for (let i = 0; i < m!.bones; i++) {
          const e = probe(probes!, i, bone).premultiply(root).elements;
          for (let r = 0; r < 3; r++) for (let k = 0; k < 4; k++) boneData[i * 12 + r * 4 + k] = e[k * 4 + r];
        }
      }
      // --- GL state, put back afterwards the way raylib left it
      const state = this.held ?? this.holdState();
      const toggle = (cap: number, on: boolean | number) => on ? gl.glEnable(cap) : gl.glDisable(cap);
      try {
        toggle(0x8db9, c.encode === "gpu");
        x.glProvokingVertex(0x8e4d); // flat values come from a triangle's first vertex, as in D3D and Vulkan
        // Unity's front faces are clockwise. The scene's own geometry was turned for GL already; ours was not.
        x.glFrontFace(c.flipped !== !raw ? 0x0901 : 0x0900);
        for (const p of usable) {
          const s = p.state;
          gl.glUseProgram(p.program);
          this.applyOverrides(key, spec, p);
          this.applyContacts(p);
          for (const k in globals) {
            const slot = p.slots.get(k);
            if (slot) this.setUniform(slot, globals[k]);
          }
          if (p.slots.has("ppMVP")) this.setUniform(p.slots.get("ppMVP")!, mvp.fromArray(world).premultiply(view).premultiply(projection).elements);
          if (this.zeroBlock) x.glBindBufferBase(0x8a11, 0, this.zeroBlock);
          if (p.bones) {
            x.glNamedBufferSubData(p.bones, 0n, BigInt(boneData!.byteLength), boneData!);
            x.glBindBufferBase(0x8a11, 1, p.bones);
          }
          toggle(GL.CULL_FACE, s.cull);
          if (s.cull) x.glCullFace(s.cull === 1 ? 0x0404 : 0x0405);
          gl.glDepthMask(s.zwrite ? 1 : 0);
          toggle(GL.DEPTH_TEST, s.ztest);
          if (s.ztest) x.glDepthFunc(0x01ff + s.ztest);
          toggle(GL.BLEND, s.srcBlend !== 1 || s.dstBlend !== 0 || s.srcBlendAlpha !== 1 || s.dstBlendAlpha !== 0);
          gl.glBlendFuncSeparate(unityBlend[s.srcBlend] ?? 1, unityBlend[s.dstBlend] ?? 0, unityBlend[s.srcBlendAlpha] ?? 1, unityBlend[s.dstBlendAlpha] ?? 0);
          gl.glBlendEquationSeparate(blendOps[s.blendOp] ?? 0x8006, blendOps[s.blendOpAlpha] ?? 0x8006);
          x.glColorMask(s.colorMask & 8 ? 1 : 0, s.colorMask & 4 ? 1 : 0, s.colorMask & 2 ? 1 : 0, s.colorMask & 1); // Unity: red is 8
          toggle(0x809e, s.alphaToMask);
          toggle(0x8037, s.offsetFactor !== 0 || s.offsetUnits !== 0);
          x.glPolygonOffset(s.offsetFactor, s.offsetUnits);
          const stencil = s.stencilComp !== 8 && s.stencilComp !== 0 || s.stencilPass !== 0 || s.stencilZFail !== 0;
          toggle(GL.STENCIL_TEST, stencil);
          if (stencil) {
            x.glStencilFunc(0x01ff + (s.stencilComp || 8), s.stencilRef, s.stencilRead);
            x.glStencilOp(stencilOps[s.stencilFail] ?? 0x1e00, stencilOps[s.stencilZFail] ?? 0x1e00, stencilOps[s.stencilPass] ?? 0x1e00);
            x.glStencilMask(s.stencilWrite);
          }
          for (let j = 0; j < p.units.length; j++) {
            textureIds[j] = this.surroundings && p.units[j].name === "unity_SpecCube0" ? this.surroundings : p.units[j].id;
            samplerIds[j] = p.units[j].sampler;
          }
          if (p.units.length) {
            x.glBindTextures(0, p.units.length, textureIds);
            x.glBindSamplers(0, p.units.length, samplerIds);
          }
          state.units = Math.max(state.units, p.units.length);
          if (raw) {
            const quads = m!.topology === 2;
            gl.glBindVertexArray(raw.vao);
            const offset = Deno.UnsafePointer.create(BigInt(m!.indexOffset + m!.first * 4));
            if (p.tessellated) {
              x.glPatchParameteri(0x8e72, quads ? 4 : m!.topology === 0 ? 3 : m!.topology === 3 ? 2 : 1);
              x.glDrawElements(0x000e, m!.count, GL.UNSIGNED_INT, offset);
            } else if (quads) {
              const ib = this.quadTriangles(m!);
              gl.glBindBuffer(0x8893, ib);
              x.glDrawElements(GL.TRIANGLES, m!.count / 4 * 6, GL.UNSIGNED_INT, null);
              gl.glBindBuffer(0x8893, raw.buffer);
            } else x.glDrawElements(topologies[m!.topology] ?? 4, m!.count, GL.UNSIGNED_INT, offset);
          } else {
            gl.glBindVertexArray(mesh.vaoId);
            const mode = p.tessellated ? 0x000e : GL.TRIANGLES;
            if (p.tessellated) x.glPatchParameteri(0x8e72, 3);
            if (mesh.indices) x.glDrawElements(mode, mesh.triangleCount * 3, GL.UNSIGNED_SHORT, null);
            else x.glDrawArrays(mode, 0, mesh.triangleCount * 3);
          }
        }
      } finally {
        if (!this.held) state.restore();
      }
    };
    return { spec, draw, draws: (path) => passes.some((p) => path === "forward" ? p.forward : p.vertex), objectMatrix };
  }

  /** Set while many programs draw in a row: the state around them is then kept once, not for every draw. */
  private held: { units: number; restore(): void } | null = null;

  /** Everything drawn by `work` is drawn by avatar programs; nobody else touches GL in it. */
  batch(work: () => void) {
    if (this.held) return work();
    rlDrawRenderBatchActive();
    const held = this.held = this.holdState();
    try {
      work();
    } finally {
      this.held = null;
      held.restore();
    }
  }

  /** Reads the GL state a draw changes. restore() puts it back the way raylib left it; units: how many texture units were used. */
  private holdState() {
    const gl = this.gl, x = this.ext, out = new Int32Array(4), get = (e: number) => (gl.glGetIntegerv(e, out), out[0]);
    const saved = {
      program: get(GL.CURRENT_PROGRAM), vao: get(GL.VERTEX_ARRAY_BINDING), unit: get(GL.ACTIVE_TEXTURE), side: get(0x0b45), depthMask: get(GL.DEPTH_WRITEMASK), depthFunc: get(0x0b74), front: get(0x0b46),
      blend: [get(0x80c9), get(0x80c8), get(0x80cb), get(0x80ca)] as const, ops: [get(0x8009), get(0x883d)] as const,
      enabled: [GL.CULL_FACE, GL.BLEND, GL.DEPTH_TEST, GL.STENCIL_TEST, 0x8037, 0x809e, 0x8db9].map((e) => [e, gl.glIsEnabled(e)] as const),
    };
    // raylib keeps nothing bound beyond the first units
    const old2D = [0, 1].map((j) => (gl.glActiveTexture(GL.TEXTURE0 + j), get(GL.TEXTURE_BINDING_2D)));
    const state = {
      units: 0,
      restore: () => {
        if (state.units) {
          x.glBindTextures(0, state.units, none);
          x.glBindSamplers(0, state.units, none);
        }
        old2D.forEach((id, j) => {
          gl.glActiveTexture(GL.TEXTURE0 + j);
          gl.glBindTexture(GL.TEXTURE_2D, id);
        });
        gl.glBindVertexArray(saved.vao);
        gl.glActiveTexture(saved.unit);
        gl.glUseProgram(saved.program);
        x.glProvokingVertex(0x8e4e);
        x.glCullFace(saved.side);
        x.glFrontFace(saved.front);
        x.glDepthFunc(saved.depthFunc);
        gl.glDepthMask(saved.depthMask);
        x.glColorMask(1, 1, 1, 1);
        x.glStencilMask(255);
        x.glPolygonOffset(0, 0);
        gl.glBlendFuncSeparate(...saved.blend);
        gl.glBlendEquationSeparate(...saved.ops);
        for (const [cap, on] of saved.enabled) (on ? gl.glEnable : gl.glDisable)(cap);
      },
    };
    return state;
  }

  private readonly quadIndices = new Map<string, number>();
  /** Quads drawn without tessellation, as two triangles each, split like D3D and Vulkan editors do: 0 1 2, 0 2 3. */
  private quadTriangles(m: MeshSpec): number {
    const id = m.data + ":" + m.first;
    const cached = this.quadIndices.get(id);
    if (cached) return cached;
    const bytes = loadBytes(m.data), q = new Uint32Array(bytes.buffer, m.indexOffset + m.first * 4, m.count), t = new Uint32Array(m.count / 4 * 6);
    for (let i = 0, o = 0; i < q.length; i += 4) for (const k of [0, 1, 2, 0, 2, 3]) t[o++] = q[i + k];
    const buffer = create(this.ext.glCreateBuffers);
    this.ext.glNamedBufferStorage(buffer, BigInt(t.byteLength), new Uint8Array(t.buffer), 0);
    this.buffers.push(buffer);
    this.quadIndices.set(id, buffer);
    return buffer;
  }

  /** Frees everything. Programs come back by themselves when they are resolved again. */
  dispose() {
    const gl = this.gl, x = this.ext, list = (v: Iterable<number>) => Uint32Array.from(v);
    for (const p of this.programs) gl.glDeleteProgram(p);
    const drop = (f: (n: number, a: Uint32Array<ArrayBuffer>) => void, ids: number[]) => ids.length && f(ids.length, list(ids));
    drop(gl.glDeleteTextures, [...this.textures.values()].map((t) => t.id));
    if (this.surroundings) drop(gl.glDeleteTextures, [this.surroundings]);
    this.surroundings = 0;
    drop(x.glDeleteFramebuffers, [...this.renderTextures.values()].map((t) => t.fbo));
    drop(x.glDeleteRenderbuffers, [...this.renderTextures.values()].map((t) => t.depth).filter(Boolean));
    drop(gl.glDeleteVertexArrays, [...this.meshes.values()].map((t) => t.vao));
    drop(gl.glDeleteBuffers, [...[...this.meshes.values()].map((t) => t.buffer), ...this.buffers, this.zeroBlock].filter(Boolean));
    drop(x.glDeleteSamplers, [...this.samplers.values()]);
    for (const m of [this.programs, this.textures, this.renderTextures, this.meshes, this.samplers, this.cache, this.specs, this.quadIndices, this.missing]) m.clear();
    this.buffers.length = 0;
    this.zeroBlock = 0;
  }
}
