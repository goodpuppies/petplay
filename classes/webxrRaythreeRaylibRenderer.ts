import { LocalMeshPrograms, type MeshProgram } from "./localMeshProgram.ts";
import type { AvatarInstance } from "./avatarPlayer.ts";
import { GL, loadGlFunctions } from "./glFunctions.ts";
import { environmentLighting, shadowLight } from "./vrchatDepth/environmentLighting.ts";
import { LIGHT_VOLUME_GLSL, lightVolumeCache } from "./vrchatDepth/lightVolumes.ts";
import { shadowFrustum, type Sphere } from "./vrchatDepth/shadowFrustum.ts";
import { LogChannel } from "@mommysgoodpuppy/logchannel";
import * as THREE from "three";
import { PathfinderTextRenderer } from "./pathfinderText.ts";
import { GlyphTextRenderer } from "./glyphText.ts";
import { DesktopTextureUploader } from "./desktopTextureUploader.ts";
import { emojiPng } from "./emoji.ts";
import { desktopCursorPoints } from "./pointerRaySmoothing.ts";
import type { PetplayRenderProps } from "./renderProps.ts";
import { beginUiAlphaBlend } from "./uiAlphaBlend.ts";
import {
  FOREGROUND_BLOCK_FRAGMENT,
  FOREGROUND_FRAGMENT,
  FOREGROUND_VERTEX,
  OCCLUDER_PIXEL_FRAGMENT,
  SHADOW_BLOCK_FRAGMENT,
  SHADOW_CASTER_FRAGMENT,
  SHADOW_CASTER_VERTEX,
  SHADOW_FRAGMENT,
} from "./vrchatDepth/foreground.ts";
import { captureTextBatchTransforms, textBatchTransformsMatch } from "./uiTextBatchTransforms.ts";
import {
  captureTextBatchContent,
  textBatchContentMatches,
  UiTextGeometryInterner,
} from "./uiTextSnapshotCache.ts";
import raylib, * as raylibBindings from "../submodules/raylib_ts_bindings_deno/raylib_bindings.ts";
import type {
  ExtractionResult,
  GeometryAsset,
  GeometryAttributeAsset,
  InstancedRenderInstance,
  MaterialAsset,
  RenderFrame,
  RenderInstance,
} from "../submodules/raythree/src/lib.ts";
import {
  UI_PANEL_DATA,
  uiRootDrawOrder,
  type WebXRRaythreeUiOrderInfo,
  type WebXRRaythreeUiPanelSnapshot,
  type WebXRRaythreeUiSnapshot,
} from "./webxrRaythreeUi.ts";

const MAX_MATERIAL_MAPS = 11;
const ZERO_POINTER = 0n;
/** Shadow map resolution (texels a side) and how dark a full shadow draws on VRChat's surfaces. */
const SHADOW_MAP_SIZE = 1024;
const SHADOW_OPACITY = 0.9;

const DEFAULT_RAYLIB_CAMERA: raylibBindings.Camera3D = {
  position: { x: 0, y: 0, z: 0 },
  target: { x: 0, y: 0, z: -1 },
  up: { x: 0, y: 1, z: 0 },
  fovy: 60,
  projection: raylibBindings.CameraProjection.CAMERA_PERSPECTIVE,
};

function isWebXrRaythreeDebugEnabled(): boolean {
  const configured = Deno.args
    .find((arg) => arg.startsWith("--webxr-raythree-debug="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  switch (configured) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    default:
      return false;
  }
}

const WEBXR_RAYTHREE_DEBUG = isWebXrRaythreeDebugEnabled();
const WEBXR_RAYTHREE_TEXT_FORCE_NON_INDEXED = false;

/**
 * A/B: set `--webxr-raythree-ui-panel-force-unbatched=1` to draw each uikit
 * panel with `drawUiPanel` (original path) instead of the batched run (`drawUiPanelOp`).
 * - If the keyboard looks **correct** with this on, the bug is in the batch
 *   path (data texture, shader, or `gl_VertexID`).
 * - If it still looks **wrong**, suspect snapshot `panel.data` / clipping, or
 *   the unbatched `UI_PANEL_*` path.
 * Use `--webxr-raythree-ui-panel-batch-debug=1` for a one-time CPU log
 * (texture size, uniform locations, sample packed floats). For GPU work,
 * temporarily replace the end of `UI_PANEL_BATCH_FRAGMENT_SHADER` with e.g.
 * `finalColor = vec4(fract(vPanelId/20.0),fract(vPanelId/3.0),0.0,1.0);` to
 * see whether `vPanelId` and `pfetch` vary per pixel.
 */
function isWebXrRaythreeUiPanelForceUnbatchedEnabled(): boolean {
  const configured = Deno.args
    .find((arg) => arg.startsWith("--webxr-raythree-ui-panel-force-unbatched="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  return configured === "1" || configured === "true" || configured === "yes" ||
    configured === "on";
}

function isWebXrRaythreeUiPanelBatchDebugEnabled(): boolean {
  const configured = Deno.args
    .find((arg) => arg.startsWith("--webxr-raythree-ui-panel-batch-debug="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  return configured === "1" || configured === "true" || configured === "yes" ||
    configured === "on";
}

const WEBXR_RAYTHREE_UI_PANEL_FORCE_UNBATCHED = isWebXrRaythreeUiPanelForceUnbatchedEnabled();
const WEBXR_RAYTHREE_UI_PANEL_BATCH_DEBUG = isWebXrRaythreeUiPanelBatchDebugEnabled();

function isWebXrRaythreeTextAssertEnabled(): boolean {
  const configured = Deno.args
    .find((arg) => arg.startsWith("--webxr-raythree-text-assert="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  switch (configured) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    default:
      return false;
  }
}

const WEBXR_RAYTHREE_TEXT_ASSERT = isWebXrRaythreeTextAssertEnabled();

type NativeMesh = {
  mesh: raylibBindings.Mesh;
  model?: raylibBindings.Model;
  /** Bone matrices of a mesh that an avatar program skins, as points; see petp-avatar-runtime nativePreview.ts. */
  avatarProbes?: Float32Array;
};

type NativeMaterial = {
  /** Key of an avatar program (localMeshProgram.ts); looked up per draw, so programs can be freed and reloaded. */
  program?: string;
  /** Unity render queue of an avatar material. */
  queue?: number;
  material: raylibBindings.Material;
  mapsBytes: Uint8Array;
  baseColor: [number, number, number, number];
  usesLighting: boolean;
  transparent: boolean;
  blendMode: raylibBindings.BlendMode;
  /** When true, draw with `rlEnableWireMode` and the same lighting `DrawMesh` as solid. */
  wireframe: boolean;
  /** Mirrors Three `Material.depthTest`; when false, draw passes rlgl depth test (HUD / laser on top). */
  depthTest: boolean;
  /** Mirrors Three `Material.depthWrite`. */
  depthWrite: boolean;
  /** Mirrors Three `Material.colorWrite`; false draws depth-only occluders. */
  colorWrite: boolean;
  /** Mirrors Three `Material.vertexColors`: the shader multiplies by the mesh's colours. */
  vertexColors: boolean;
};

type LightingShader = {
  shader: raylibBindings.Shader;
  lightPositionLoc: number;
  lightColorLoc: number;
  ambientColorLoc: number;
  viewPositionLoc: number;
  lightIntensityLoc: number;
  lightRangeLoc: number;
  baseColorLoc: number;
  vertexColorsLoc: number;
  /** VRChat's lighting at the wearer (`vrchatDepth/environmentLighting.ts`). */
  envEnabledLoc: number;
  shLocs: number[]; // uSHAr, uSHAg, uSHAb, uSHBr, uSHBg, uSHBb
  shCLoc: number;
  envAxisLocs: number[]; // uEnvX, uEnvY, uEnvZ: tracking → Unity world, by column
  mainDirLoc: number;
  mainColorLoc: number;
  envOriginLoc: number;
  envScaleLoc: number;
  vertexLightLocs: number[]; // uVLX, uVLY, uVLZ, uVLAtten
  vertexLightColorLocs: number[]; // uVLColor0..3
};

/** Raylib's default shader plus Three's `vertexColors` switch, for unlit materials. */
type UnlitShader = {
  shader: raylibBindings.Shader;
  vertexColorsLoc: number;
};

type UiPanelShader = {
  shader: raylibBindings.Shader;
  mvpLoc: number;
  worldLoc: number;
  clippingLoc: number;
  backgroundColorLoc: number;
  borderColorLoc: number;
  borderSizeLoc: number;
  borderRadiusLoc: number;
  dimensionsLoc: number;
  hasTextureLoc: number;
  uvTransformLoc: number;
  depthOffsetLoc: number;
};

type UiTextShader = {
  shader: raylibBindings.Shader;
  mvpLoc: number;
  tintLoc: number;
  pxRangeLoc: number;
  atlasSizeLoc: number;
};

type UiTextBatchShader = {
  shader: raylibBindings.Shader;
  mvpLoc: number;
};

/**
 * Encoded bytes for long-lived raylib structs (shaders, meshes, materials). The bindings accept
 * raw struct bytes, so hot draw calls skip re-encoding the same object on every call. Only for
 * objects whose fields never change after creation; a replaced mesh is a new object.
 */
const structBytes = new WeakMap<object, raylibBindings.StructBytes>();
function cachedStruct<T extends object>(
  value: T,
  def: { toBytes(value: T): Uint8Array },
): raylibBindings.StructBytes<T> {
  let bytes = structBytes.get(value);
  if (bytes === undefined) {
    bytes = def.toBytes(value);
    structBytes.set(value, bytes);
  }
  return bytes;
}

/** Hot-path raylib calls with cached struct arguments. */
const rlFast = {
  SetShaderValue(
    shader: raylibBindings.Shader,
    loc: number,
    value: raylibBindings.VoidPointer,
    type: number,
  ): void {
    raylib.H.SetShaderValue(cachedStruct(shader, raylibBindings.Shader), loc, value, type);
  },
  SetShaderValueMatrix(
    shader: raylibBindings.Shader,
    loc: number,
    mat: raylibBindings.StructLike<raylibBindings.Matrix>,
  ): void {
    raylib.H.SetShaderValueMatrix(cachedStruct(shader, raylibBindings.Shader), loc, mat);
  },
  DrawMesh(
    mesh: raylibBindings.Mesh,
    material: raylibBindings.Material,
    transform: raylibBindings.StructLike<raylibBindings.Matrix>,
  ): void {
    raylib.H.DrawMesh(
      cachedStruct(mesh, raylibBindings.Mesh),
      cachedStruct(material, raylibBindings.Material),
      transform,
    );
  },
};

type UiPanelBatchShader = {
  shader: raylibBindings.Shader;
  mvpLoc: number;
  /** First data-texture row of the run being drawn (runs share one frame texture). */
  rowOffsetLoc: number;
  /** `texture0` (MAP_ALBEDO) — for debug; bound via `material.maps` + DrawMesh, not SetShaderValueTexture. */
  texture0Loc: number;
};

type UiTextMeshCacheEntry = {
  mesh: NativeMesh;
  version: number;
};

type UiTextCpuGeometryCacheEntry = {
  geometry: MsdfCpuGeometry;
  version: number;
};

/**
 * Quads for one batched panel run. Each run within a frame owns its slot, so a run never
 * overwrites a buffer an earlier draw in the same frame still reads, and a slot's vertex count
 * is stable from frame to frame. The second eye reuses the first eye's upload when the run holds
 * the same panels in the same frame. Even and odd frames use separate slots.
 */
type UiPanelRunSlot = {
  mesh: DynamicNativeMesh | null;
  frame: number;
  panels: WebXRRaythreeUiPanelSnapshot[];
};

/** Style rows for every batched panel of a frame: one texture, uploaded once per frame. */
type UiPanelFrameData = {
  bytes: Uint8Array | null;
  texture: raylibBindings.Texture2D | null;
  texH: number;
  frame: number;
  panels: WebXRRaythreeUiPanelSnapshot[];
};

/** Rows one frame texture may hold; runs past it draw per panel. */
const UI_PANEL_FRAME_ROWS = 4096;

type UiDrawOp =
  | {
    kind: "panels";
    panels: WebXRRaythreeUiPanelSnapshot[];
    drawn: WebXRRaythreeUiPanelSnapshot[];
    rowOffset: number;
    slot: UiPanelRunSlot | null;
  }
  | { kind: "image"; image: WebXRRaythreeUiSnapshot["images"][number] }
  | { kind: "texts"; texts: WebXRRaythreeUiSnapshot["texts"] };

type DynamicNativeMesh = NativeMesh & {
  vertexCount: number;
};

/**
 * MSDF atlases by font id, mirroring `MSDF_FONTS` in `msdf-text.tsx`. The three
 * side bakes glyph UVs against one of these; this is the matching texture.
 *
 * Icons are a font here rather than images, so they need no path of their own —
 * only that the atlas be selectable per text run.
 */
const MSDF_ATLAS_PATHS: Record<string, URL> = {
  roboto: new URL(
    "../submodules/threewebxrwebgpudeno/vendor/three-msdf-text-utils/demo/fonts/roboto/roboto-regular.png",
    import.meta.url,
  ),
  "material-icons": new URL(
    "../resources/fonts/material-icons/material-icons.png",
    import.meta.url,
  ),
  arimo: new URL("../resources/fonts/arimo/arimo.png", import.meta.url),
};

const DEFAULT_MSDF_FONT = "roboto";

/**
 * Four clip planes that never cut anything.
 *
 * The shader tests `dot(worldPos, plane.xyz) + plane.w > 0`, so "never clip" is
 * a zero normal with a large positive offset — every point is then trivially
 * inside. Filling this with large *negative* values instead (the obvious guess)
 * makes the distance negative everywhere and discards the whole quad.
 */
const UI_IMAGE_NO_CLIP = new Float32Array([
  0,
  0,
  0,
  1e6,
  0,
  0,
  0,
  1e6,
  0,
  0,
  0,
  1e6,
  0,
  0,
  0,
  1e6,
]);

/**
 * UV scale/offset that makes an image `cover` its panel without distortion.
 *
 * The shorter axis is left at 1 and the longer one is scaled down, which crops
 * rather than letterboxes. `focus` picks which part of the cropped axis
 * survives — 0.5 centres it, 1 keeps the far edge.
 */
function computeCoverUv(
  imageWidth: number,
  imageHeight: number,
  panelWidth: number,
  panelHeight: number,
  fit: "cover" | "contain" | "stretch",
  focus: [number, number],
): [number, number, number, number] {
  if (fit === "stretch" || imageWidth <= 0 || imageHeight <= 0) {
    return [1, 1, 0, 0];
  }
  const imageAspect = imageWidth / imageHeight;
  const panelAspect = panelWidth / Math.max(panelHeight, 0.0001);
  if (fit === "contain") {
    // Fit the full image inside the box without cropping; out-of-range UVs are discarded in shader.
    const scaleX = imageAspect > panelAspect ? 1 : panelAspect / imageAspect;
    const scaleY = imageAspect > panelAspect ? imageAspect / panelAspect : 1;
    return [scaleX, scaleY, (1 - scaleX) * focus[0], (1 - scaleY) * focus[1]];
  }
  // Scale the axis that has surplus, so the other one fills exactly.
  const scaleX = imageAspect > panelAspect ? panelAspect / imageAspect : 1;
  const scaleY = imageAspect > panelAspect ? 1 : imageAspect / panelAspect;
  return [scaleX, scaleY, (1 - scaleX) * focus[0], (1 - scaleY) * focus[1]];
}

function parseHexRgb(hex: string | undefined): [number, number, number] {
  if (!hex) return [1, 1, 1];
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [1, 1, 1];
  const v = Number.parseInt(m[1]!, 16);
  return [((v >> 16) & 0xff) / 255, ((v >> 8) & 0xff) / 255, (v & 0xff) / 255];
}

/**
 * Images available to the UI, by id.
 *
 * Only a string id crosses the snapshot boundary — the renderer owns loading
 * and caching, exactly as it does for the MSDF atlases above. That keeps
 * pixel data out of the per-frame snapshot entirely.
 *
 * A registry covers the static cases (a wallpaper, a logo). Dynamic sources —
 * album art, window thumbnails — will want a `registerUiTexture(id, pixels)`
 * companion; deliberately not built until a caller needs it.
 */
const UI_TEXTURE_PATHS: Record<string, URL> = {
  wallpaper: new URL("../resources/ui/wallpaper.png", import.meta.url),
  petplay: new URL("../resources/PetPlay.png", import.meta.url),
};
/** `file:` textures kept on the GPU. More than are ever shown at once; a dropped one can reload. */
const MAX_FILE_TEXTURES = 96;
// Typical msdfgen pxRange=4. Roboto atlas from three-msdf-text-utils was generated with this.
const MSDF_PX_RANGE = 4;

export class WebXRRaythreeRaylibRenderer {
  /**
   * Hides UI behind solid objects. The headset draws it over them (see `drawUiSnapshot`), which looks
   * wrong from anywhere else.
   */
  uiBehindMeshes = false;
  private readonly baseMaterial: raylibBindings.Material;
  private readonly lightingShader: LightingShader;
  private readonly unlitShader: UnlitShader;
  private readonly uiPanelShader: UiPanelShader;
  private readonly uiTextShader: UiTextShader;
  private readonly uiPanelMesh: NativeMesh;
  private readonly uiMaterialBytes: Uint8Array;
  private readonly uiMaterial: raylibBindings.Material;
  private readonly uiTextMaterialBytes: Uint8Array;
  private readonly uiTextMaterial: raylibBindings.Material;
  private readonly geometries = new Map<number, NativeMesh>();
  private readonly geometryRevisions = new Map<number, number>();
  private readonly materials = new Map<number, NativeMaterial>();
  private readonly materialRevisions = new Map<number, number>();
  private readonly uiTextMeshes = new Map<string, UiTextMeshCacheEntry>();
  private readonly uiTextCpuGeometries = new WeakMap<
    object,
    UiTextCpuGeometryCacheEntry
  >();
  private readonly loggedTextGeometryValidation = new Set<string>();
  private readonly uiTextures = new Map<string, raylibBindings.Texture2D>();
  private readonly uiTextureSizes = new Map<string, [number, number]>();
  private readonly uiTextureLoadFailed = new Set<string>();
  private readonly uiMsdfAtlases = new Map<string, raylibBindings.Texture2D>();
  private readonly uiMsdfAtlasSizes = new Map<string, [number, number]>();
  private readonly uiMsdfAtlasLoadFailed = new Set<string>();
  private readonly instanceMatrix = new THREE.Matrix4();
  private readonly worldMatrix = new THREE.Matrix4();
  private localPrograms?: LocalMeshPrograms;
  private readonly meshProjection = new THREE.Matrix4();
  private readonly sortMatrix = new THREE.Matrix4();
  private readonly sortVector = new THREE.Vector3();
  private uiPanelDepths = new Float64Array(0);
  private uiTextDepths = new Float64Array(0);
  private readonly uiSortOrder: number[] = [];
  private readonly transparentInstanceScratch: Array<
    RenderInstance | InstancedRenderInstance
  > = [];
  /** Filled from the current view matrix per frame; `getWorldMatrixViewDepth` reads it (do not re-enter before a sort has finished). */
  private readonly raylibMatrixBytes = new Uint8Array(raylibBindings.Matrix.byteSize);
  private readonly raylibMatrixFloats = new Float32Array(this.raylibMatrixBytes.buffer);
  private readonly uiMvpP = new THREE.Matrix4();
  private readonly uiMvpV = new THREE.Matrix4();
  private readonly uiMvpW = new THREE.Matrix4();
  private readonly uiMvp = new THREE.Matrix4();
  /** Precomputed `projection * view` for the current uikit pass (one per eye); MVP = uiMvpPV * world. */
  private readonly uiMvpPV = new THREE.Matrix4();
  private readonly uiTextBatchShader: UiTextBatchShader;
  private readonly uiTextBatchMaterialBytes: Uint8Array;
  private readonly uiTextBatchMaterial: raylibBindings.Material;
  private readonly uiPanelBatchShader: UiPanelBatchShader;
  private readonly uiPanelBatchMaterialBytes: Uint8Array;
  private readonly uiPanelBatchMaterial: raylibBindings.Material;
  private readonly uiTextGeometryInterner = new UiTextGeometryInterner();
  private work = {
    textGeometryBuilds: 0,
    textBatchRebuilds: 0,
    textBatchHits: 0,
    textVerticesUploaded: 0,
  };
  private readonly uiTextBatchMeshes = new Map<
    string,
    {
      mesh: DynamicNativeMesh;
      content: ReturnType<typeof captureTextBatchContent>;
      worldMatrices: Float64Array;
    }
  >();
  private textBatchPoolPos = new Float32Array(0);
  private textBatchPoolN = new Float32Array(0);
  private textBatchPoolUv = new Float32Array(0);
  private textBatchPoolC = new Uint8Array(0);
  private textBatchPoolCap = 0;
  private uiPanelDataTexW = 9;
  private uiPanelRunSlots: UiPanelRunSlot[] = [];
  /** Each UI root's backmost mostly-opaque panel this frame: what {@link writeUiDepth} draws. */
  private readonly uiDepthPanels: WebXRRaythreeUiPanelSnapshot[] = [];
  private uiPanelFrameData: UiPanelFrameData[] = [];
  /** Advanced once per stereo frame by `beginUiFrame`; scopes panel-run reuse to one frame. */
  private uiFrame = 0;
  private uiPanelBatchPoolPos = new Float32Array(0);
  private uiPanelBatchPoolN = new Float32Array(0);
  private uiPanelBatchPoolUv = new Float32Array(0);
  private uiPanelBatchPoolC = new Uint8Array(0);
  private readonly clipV4 = new THREE.Vector4();
  private readonly identityMatrix16 = new Float32Array([
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
  ]);
  private lastBatchedTextAtlasId = 0;
  private readonly loggedTextCounts = new Set<number>();
  private readonly loggedWarnings = new Set<string>();
  private readonly loggedSkippedGeometryIds = new Set<number>();
  private readonly loggedProjectionSummary = new Set<string>();
  private loggedUiPanelBatchDebugOnce = false;
  private loggedUiPanelForceUnbatchedOnce = false;
  private pathfinderText: PathfinderTextRenderer | null;
  private glyphText: GlyphTextRenderer | null = null;
  private windfoilText: PathfinderTextRenderer | null = null;
  private textRenderer: "msdf" | "pathfinder" | "glyph" | "windfoil";
  private foreground: import("./vrchatDepth/foreground.ts").DepthForeground | null = null;
  private volumeGpu:
    | { texture: raylibBindings.Texture2D; revision: number; dataRevision: number }
    | null = null;
  private spatialLightingEnabled = true;
  setSpatialLightingEnabled(enabled: boolean) {
    this.spatialLightingEnabled = enabled;
  }
  private spatialLightingStrength = 1;
  setSpatialLightingStrength(strength: number) {
    this.spatialLightingStrength = Number.isFinite(strength)
      ? Math.max(0, Math.min(8, strength))
      : 1;
  }
  private syncLightVolumes() {
    const snapshot = this.spatialLightingEnabled && environmentLighting()
      ? lightVolumeCache.snapshot()
      : null;
    const loc = raylib.H.GetShaderLocation(this.lightingShader.shader, "uLV");
    setShaderVec4(
      this.lightingShader.shader,
      loc,
      snapshot
        ? [
          snapshot.count,
          snapshot.additive,
          Number(snapshot.probesBlend),
          Number(snapshot.sharpBounds),
        ]
        : [0, 0, 0, 0],
    );
    setShaderFloat(
      this.lightingShader.shader,
      raylib.H.GetShaderLocation(this.lightingShader.shader, "uLVMaxAdditive"),
      snapshot?.maxAdditive ?? 0,
    );
    setShaderFloat(
      this.lightingShader.shader,
      raylib.H.GetShaderLocation(this.lightingShader.shader, "uLVStrength"),
      this.spatialLightingStrength,
    );
    if (!snapshot) return;
    if (this.volumeGpu?.revision === snapshot.revision) return;
    if (
      this.volumeGpu && this.volumeGpu.texture.width === snapshot.width &&
      this.volumeGpu.texture.height === snapshot.height
    ) {
      if (this.volumeGpu.dataRevision === snapshot.dataRevision) {
        // Animated transform/tint updates touch only the metadata table, not the atlas.
        raylib.H.UpdateTextureRec(
          this.volumeGpu.texture,
          { x: 0, y: 0, width: 512, height: 1 },
          Deno.UnsafePointer.of(snapshot.texture.subarray(0, 512 * 4)),
        );
      } else {raylib.H.UpdateTexture(
          this.volumeGpu.texture,
          Deno.UnsafePointer.of(snapshot.texture),
        );}
      this.volumeGpu.dataRevision = snapshot.dataRevision;
      this.volumeGpu.revision = snapshot.revision;
    } else {
      if (this.volumeGpu) raylib.H.UnloadTexture(this.volumeGpu.texture);
      const texture = raylib.H.LoadTextureFromImage(
        {
          data: pointerAddress(snapshot.texture),
          width: snapshot.width,
          height: snapshot.height,
          mipmaps: 1,
          format: raylib.PixelFormat.PIXELFORMAT_UNCOMPRESSED_R32G32B32A32,
        } as unknown as raylibBindings.Image,
      );
      raylib.H.SetTextureFilter(texture, raylib.TextureFilter.TEXTURE_FILTER_POINT);
      raylib.H.SetTextureWrap(texture, raylib.TextureWrap.TEXTURE_WRAP_CLAMP);
      this.volumeGpu = {
        texture,
        revision: snapshot.revision,
        dataRevision: snapshot.dataRevision,
      };
    }
  }
  private foregroundGpu: {
    shader: raylibBindings.Shader;
    material: raylibBindings.Material;
    maps: Uint8Array;
    texture: raylibBindings.Texture2D | null;
    revision: number;
    projectionLoc: number;
    depthLoc: number;
  } | null = null;
  /** Same pass, decoding the depth block from VRChat's window texture (`DepthForeground.block`). */
  private foregroundBlockGpu: {
    shader: raylibBindings.Shader;
    material: raylibBindings.Material;
    maps: Uint8Array;
    lut: raylibBindings.Texture2D;
    lutBytes: Uint8Array;
    projectionLoc: number;
    depthLoc: number;
    blockLoc: number;
    layoutLoc: number;
    bitsLoc: number;
    calLoc: number;
    table: raylibBindings.Texture2D | null;
    tableRevision: number;
  } | null = null;
  /** VR occlusion from the depth block in VRChat's window texture (`setDepthOccluder`). */
  private occluder: DepthOccluder | null = null;
  /** Set when the occluder failed; it stays off for this renderer. */
  occluderError: string | null = null;
  private occluderGpu: {
    shader: raylibBindings.Shader;
    material: raylibBindings.Material;
    maps: Uint8Array;
    lut: raylibBindings.Texture2D;
    lutBytes: Uint8Array;
    table: raylibBindings.Texture2D | null;
    tableRevision: number;
    locs: Map<string, number>;
  } | null = null;

  /** Desktop-only opt-in; ordinary/headset renderers never allocate this pass. */
  /**
   * PetPlay's objects cast shadows onto VRChat's surfaces (the depth foreground's pixels) from
   * VRChat's light (`environmentLighting.ts` `shadowLight`). Only where the depth foreground is
   * set, and only for renderers that draw to the screen: the shadow map pass uses its own render
   * target, which can't nest inside a caller's.
   */
  setShadows(enabled: boolean) {
    this.shadowsEnabled = enabled;
    if (!enabled) this.shadowFrame = null;
  }
  private shadowsEnabled = false;
  private shadowGpu: {
    target: raylibBindings.RenderTexture2D;
    material: raylibBindings.Material;
    shader: raylibBindings.Shader;
  } | null = null;
  /** This frame's light view, when the shadow map holds casters. */
  private shadowFrame: { matrix: number[]; strength: number; depthRange: number } | null = null;
  private readonly meshBounds = new WeakMap<NativeMesh, Sphere>();
  private shadowReceivers = new Map<"texture" | "block", {
    shader: raylibBindings.Shader;
    locs: Map<string, number>;
    invViewLoc: number;
    projXYLoc: number;
    lightLoc: number;
    shadowLoc: number;
  }>();

  /** Renders the shadow map for this frame's lit opaque objects; sets `shadowFrame`. */
  private renderShadowMap(frame: RenderFrame): void {
    this.shadowFrame = null;
    if (!this.shadowsEnabled || !this.foreground) return;
    const env = environmentLighting();
    const light = env && shadowLight(env);
    if (!light) return;
    const casters: { mesh: NativeMesh; world: ArrayLike<number> }[] = [];
    const spheres: Sphere[] = [];
    const m = new THREE.Matrix4();
    for (const instance of frame.instances) {
      if (isInstancedInstance(instance) || instance.hudOverUi) continue;
      const mesh = this.geometries.get(instance.geometryId);
      const material = this.materials.get(instance.materialId);
      if (
        !mesh || !material || !material.usesLighting || material.transparent || !material.colorWrite
      ) continue;
      let local = this.meshBounds.get(mesh);
      if (!local) {
        const box = raylib.H.GetMeshBoundingBox(mesh.mesh) as unknown as {
          min: { x: number; y: number; z: number };
          max: { x: number; y: number; z: number };
        };
        local = {
          center: [
            (box.min.x + box.max.x) / 2,
            (box.min.y + box.max.y) / 2,
            (box.min.z + box.max.z) / 2,
          ],
          radius: Math.hypot(box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z) /
            2,
        };
        this.meshBounds.set(mesh, local);
      }
      m.fromArray(instance.worldMatrix as unknown as number[]);
      const center = new THREE.Vector3(...local.center).applyMatrix4(m);
      spheres.push({ center: center.toArray(), radius: local.radius * m.getMaxScaleOnAxis() });
      casters.push({ mesh, world: instance.worldMatrix });
    }
    const frustum = shadowFrustum(light.direction, spheres);
    if (!frustum) return;
    let gpu = this.shadowGpu;
    if (!gpu) {
      const shader = raylib.H.LoadShaderFromMemory(SHADOW_CASTER_VERTEX, SHADOW_CASTER_FRAGMENT);
      const target = raylib.H.LoadRenderTexture(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
      raylib.H.SetTextureFilter(target.texture, raylib.TextureFilter.TEXTURE_FILTER_POINT);
      raylib.H.SetTextureWrap(target.texture, raylib.TextureWrap.TEXTURE_WRAP_CLAMP);
      const maps = cloneMaterialMaps(this.baseMaterial);
      gpu = this.shadowGpu = {
        target,
        shader,
        material: {
          ...this.baseMaterial,
          shader,
          maps: pointerAddress(maps),
        } as unknown as raylibBindings.Material,
      };
      this.shadowMapsKeepAlive = maps;
    }
    raylib.H.BeginTextureMode(gpu.target);
    try {
      raylib.H.ClearBackground(raylib.WHITE);
      raylib.H.BeginMode3D(DEFAULT_RAYLIB_CAMERA);
      raylib.H.rlSetMatrixProjection(this.matrixForDraw(frustum.projection.elements));
      raylib.H.rlSetMatrixModelview(this.matrixForDraw(frustum.view.elements));
      setUiBackfaceCullingEnabled(false);
      try {
        for (const caster of casters) {
          rlFast.DrawMesh(caster.mesh.mesh, gpu.material, this.matrixForDraw(caster.world));
        }
      } finally {
        setUiBackfaceCullingEnabled(true);
      }
      raylib.H.EndMode3D();
    } finally {
      raylib.H.EndTextureMode();
    }
    this.shadowFrame = {
      matrix: [...frustum.matrix.elements],
      strength: light.strength,
      depthRange: frustum.depthRange,
    };
  }
  private shadowMapsKeepAlive: Uint8Array | null = null;

  /** Darkens VRChat's surfaces where PetPlay's shadow map says they're blocked. */
  private drawForegroundShadows(
    source: "texture" | "block",
    depthMaterial: raylibBindings.Material,
    depthMaps: Uint8Array,
    projection: Float32Array,
    viewMatrix: Float32Array,
    uniforms: Record<string, number[]>,
  ): void {
    const shadow = this.shadowFrame;
    if (!shadow || !this.shadowGpu) return;
    let receiver = this.shadowReceivers.get(source);
    if (!receiver) {
      const shader = raylib.H.LoadShaderFromMemory(
        FOREGROUND_VERTEX,
        source === "block" ? SHADOW_BLOCK_FRAGMENT : SHADOW_FRAGMENT,
      );
      // raylib binds material map i to the sampler at locs[SHADER_LOC_MAP_ALBEDO + i] and only
      // names texture0..2 itself: point map 3 (roughness) at texture3.
      const locs = new Int32Array(
        new Deno.UnsafePointerView(
          Deno.UnsafePointer.create(BigInt(shader.locs as unknown as bigint))!,
        ).getArrayBuffer(32 * 4),
      );
      locs[raylibBindings.ShaderLocationIndex.SHADER_LOC_MAP_ALBEDO + 3] = raylib.H
        .GetShaderLocation(shader, "texture3");
      receiver = {
        shader,
        locs: new Map(),
        invViewLoc: raylib.H.GetShaderLocation(shader, "uInvView"),
        projXYLoc: raylib.H.GetShaderLocation(shader, "uProjXY"),
        lightLoc: raylib.H.GetShaderLocation(shader, "uLightMatrix"),
        shadowLoc: raylib.H.GetShaderLocation(shader, "uShadow"),
      };
      this.shadowReceivers.set(source, receiver);
    }
    // Same decode inputs as the depth pass: its uniforms and its maps, plus the shadow map in slot 3.
    for (const [name, value] of Object.entries(uniforms)) {
      let loc = receiver.locs.get(name);
      if (loc === undefined) {
        receiver.locs.set(name, loc = raylib.H.GetShaderLocation(receiver.shader, name));
      }
      setShaderVec4(receiver.shader, loc, value as [number, number, number, number]);
    }
    const roughness = readMaterialMap(
      depthMaps,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ROUGHNESS,
    );
    writeMaterialMap(depthMaps, raylibBindings.MaterialMapIndex.MATERIAL_MAP_ROUGHNESS, {
      ...roughness,
      texture: this.shadowGpu.target.texture,
    });
    const invView = new THREE.Matrix4().fromArray(viewMatrix as unknown as number[]).invert();
    rlFast.SetShaderValueMatrix(
      receiver.shader,
      receiver.invViewLoc,
      this.matrixForDraw(invView.elements),
    );
    rlFast.SetShaderValueMatrix(
      receiver.shader,
      receiver.lightLoc,
      this.matrixForDraw(shadow.matrix),
    );
    setShaderVec4(receiver.shader, receiver.projXYLoc, [
      projection[0],
      projection[5],
      projection[8],
      projection[9],
    ]);
    // Bias: 3 cm, in light-depth units.
    setShaderVec4(receiver.shader, receiver.shadowLoc, [
      shadow.strength * SHADOW_OPACITY,
      1 / SHADOW_MAP_SIZE,
      0.03 / shadow.depthRange,
      0,
    ]);
    const material = {
      ...(depthMaterial as unknown as object),
      shader: receiver.shader,
    } as unknown as raylibBindings.Material;
    setUiDepthMaskEnabled(false);
    setUiDepthTestEnabled(false);
    setUiBackfaceCullingEnabled(false);
    beginUiAlphaBlend();
    try {
      rlFast.DrawMesh(this.uiPanelMesh.mesh, material, this.matrixForDraw(this.identityMatrix16));
    } finally {
      raylib.H.EndBlendMode();
      setUiBackfaceCullingEnabled(true);
      setUiDepthTestEnabled(true);
      setUiDepthMaskEnabled(true);
      writeMaterialMap(
        depthMaps,
        raylibBindings.MaterialMapIndex.MATERIAL_MAP_ROUGHNESS,
        roughness,
      );
    }
  }

  setDepthForeground(frame: import("./vrchatDepth/foreground.ts").DepthForeground | null) {
    this.foreground = frame;
  }

  private drawDepthForegroundBlock(
    projection: Float32Array,
    viewMatrix: Float32Array,
    frame: import("./vrchatDepth/foreground.ts").DepthForeground,
    block: import("./vrchatDepth/foreground.ts").DepthForegroundBlock,
  ) {
    let gpu = this.foregroundBlockGpu;
    if (!gpu) {
      const shader = raylib.H.LoadShaderFromMemory(FOREGROUND_VERTEX, FOREGROUND_BLOCK_FRAGMENT);
      const { maps, lut, lutBytes } = createBlockInputs(this.baseMaterial);
      gpu = this.foregroundBlockGpu = {
        shader,
        maps,
        lut,
        lutBytes,
        projectionLoc: raylib.H.GetShaderLocation(shader, "uProjection"),
        depthLoc: raylib.H.GetShaderLocation(shader, "uDepth"),
        blockLoc: raylib.H.GetShaderLocation(shader, "uBlock"),
        layoutLoc: raylib.H.GetShaderLocation(shader, "uLayout"),
        bitsLoc: raylib.H.GetShaderLocation(shader, "uBits"),
        calLoc: raylib.H.GetShaderLocation(shader, "uCal"),
        table: null,
        tableRevision: -1,
        material: {
          ...this.baseMaterial,
          shader,
          maps: pointerAddress(maps),
        } as unknown as raylibBindings.Material,
      };
    }
    const table = block.table3d;
    bindBlockInputs(gpu, block);
    const logRange = Math.log(block.depthFar / block.depthRef);
    const uniforms: Record<string, number[]> = {
      uCal: table ? [1, table.size, table.tiles, logRange] : [0, 0, 0, logRange],
      uProjection: [
        projection[10],
        projection[14],
        raylib.GetRenderWidth(),
        raylib.GetRenderHeight(),
      ],
      uDepth: [frame.scale, frame.biasMeters ?? 0.02, 0, 0],
      uBlock: [block.x0, block.y0, block.pitch, block.gridWidth],
      uLayout: [block.dataStartRow, block.depthWidth, block.depthHeight, block.depthRef],
      uBits: [block.bits[0], block.bits[1], block.bits[2], block.depthStartCell],
    };
    setShaderVec4(gpu.shader, gpu.calLoc, uniforms.uCal as [number, number, number, number]);
    setShaderVec4(
      gpu.shader,
      gpu.projectionLoc,
      uniforms.uProjection as [number, number, number, number],
    );
    setShaderVec4(gpu.shader, gpu.depthLoc, uniforms.uDepth as [number, number, number, number]);
    setShaderVec4(gpu.shader, gpu.blockLoc, uniforms.uBlock as [number, number, number, number]);
    setShaderVec4(gpu.shader, gpu.layoutLoc, [
      block.dataStartRow,
      block.depthWidth,
      block.depthHeight,
      block.depthRef,
    ]);
    setShaderVec4(gpu.shader, gpu.bitsLoc, [
      block.bits[0],
      block.bits[1],
      block.bits[2],
      block.depthStartCell,
    ]);
    setUiDepthMaskEnabled(true);
    setUiDepthTestEnabled(true);
    setUiColorMaskEnabled(false);
    setUiBackfaceCullingEnabled(false);
    try {
      rlFast.DrawMesh(
        this.uiPanelMesh.mesh,
        gpu.material,
        this.matrixForDraw(this.identityMatrix16),
      );
    } finally {
      setUiBackfaceCullingEnabled(true);
      setUiColorMaskEnabled(true);
    }
    this.drawForegroundShadows("block", gpu.material, gpu.maps, projection, viewMatrix, uniforms);
  }

  private drawDepthForeground(projection: Float32Array, viewMatrix: Float32Array) {
    const frame = this.foreground;
    if (!frame) return;
    if (frame.block) {
      this.drawDepthForegroundBlock(projection, viewMatrix, frame, frame.block);
      return;
    }
    let gpu = this.foregroundGpu;
    if (!gpu) {
      const shader = raylib.H.LoadShaderFromMemory(FOREGROUND_VERTEX, FOREGROUND_FRAGMENT);
      const maps = cloneMaterialMaps(this.baseMaterial);
      gpu = this.foregroundGpu = {
        shader,
        maps,
        texture: null,
        revision: -1,
        projectionLoc: raylib.H.GetShaderLocation(shader, "uProjection"),
        depthLoc: raylib.H.GetShaderLocation(shader, "uDepth"),
        material: {
          ...this.baseMaterial,
          shader,
          maps: pointerAddress(maps),
        } as unknown as raylibBindings.Material,
      };
    }
    if (!gpu.texture || gpu.texture.width !== frame.width || gpu.texture.height !== frame.height) {
      if (gpu.texture) raylib.H.UnloadTexture(gpu.texture);
      // LoadTextureFromImage copies synchronously. This image points to JS memory and must not be unloaded.
      gpu.texture = raylib.H.LoadTextureFromImage(
        {
          data: pointerAddress(frame.depth),
          width: frame.width,
          height: frame.height,
          mipmaps: 1,
          format: raylib.PixelFormat.PIXELFORMAT_UNCOMPRESSED_R32,
        } as unknown as raylibBindings.Image,
      );
      raylib.H.SetTextureFilter(gpu.texture, raylib.TextureFilter.TEXTURE_FILTER_POINT);
      raylib.H.SetTextureWrap(gpu.texture, raylib.TextureWrap.TEXTURE_WRAP_CLAMP);
      gpu.revision = frame.revision;
      const map = readMaterialMap(gpu.maps, raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO);
      writeMaterialMap(gpu.maps, raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO, {
        ...map,
        texture: gpu.texture,
      });
    } else if (gpu.revision !== frame.revision) {
      raylib.H.UpdateTexture(gpu.texture, Deno.UnsafePointer.of(frame.depth));
      gpu.revision = frame.revision;
    }
    const uniforms: Record<string, number[]> = {
      uProjection: [
        projection[10],
        projection[14],
        raylib.GetRenderWidth(),
        raylib.GetRenderHeight(),
      ],
      uDepth: [frame.scale, frame.biasMeters ?? 0.02, 0, 0],
    };
    setShaderVec4(
      gpu.shader,
      gpu.projectionLoc,
      uniforms.uProjection as [number, number, number, number],
    );
    setShaderVec4(gpu.shader, gpu.depthLoc, uniforms.uDepth as [number, number, number, number]);
    setUiDepthMaskEnabled(true);
    setUiDepthTestEnabled(true);
    setUiColorMaskEnabled(false);
    setUiBackfaceCullingEnabled(false);
    try {
      rlFast.DrawMesh(
        this.uiPanelMesh.mesh,
        gpu.material,
        this.matrixForDraw(this.identityMatrix16),
      );
    } finally {
      setUiBackfaceCullingEnabled(true);
      setUiColorMaskEnabled(true);
    }
    this.drawForegroundShadows("texture", gpu.material, gpu.maps, projection, viewMatrix, uniforms);
  }

  /** VR occlusion (`DepthOccluder`); null stops drawing it. */
  setDepthOccluder(occluder: DepthOccluder | null) {
    this.occluder = occluder;
  }

  /** Full source depth per fragment; no 128-square triangle resampling. */
  private readonly occluderViewport = new Int32Array(4);
  private readonly occluderEyeToCamera = new THREE.Matrix4();
  private drawDepthOccluder(projection: Float32Array, view: Float32Array) {
    const occluder = this.occluder;
    if (!occluder) return;
    const block = occluder.block;
    let gpu = this.occluderGpu;
    if (!gpu) {
      const shader = raylib.H.LoadShaderFromMemory(FOREGROUND_VERTEX, OCCLUDER_PIXEL_FRAGMENT);
      // A failed compile falls back to raylib's default shader, which would draw the grid's raw
      // (quad, corner) coordinates as invisible depth: refuse instead.
      if (shader.id === (this.baseMaterial.shader as unknown as { id: number }).id) {
        throw new Error("VR occluder shader failed to compile");
      }
      const { maps, lut, lutBytes } = createBlockInputs(this.baseMaterial);
      gpu = this.occluderGpu = {
        shader,
        maps,
        lut,
        lutBytes,
        table: null,
        tableRevision: -1,
        locs: new Map(),
        material: {
          ...this.baseMaterial,
          shader,
          maps: pointerAddress(maps),
        } as unknown as raylibBindings.Material,
      };
    }
    bindBlockInputs(gpu, block);
    const loc = (name: string) => {
      let value = gpu!.locs.get(name);
      if (value === undefined) {
        gpu!.locs.set(name, value = raylib.H.GetShaderLocation(gpu!.shader, name));
      }
      return value;
    };
    const p = occluder.projection;
    const logRange = Math.log(block.depthFar / block.depthRef);
    const table = block.table3d;
    setShaderVec4(
      gpu.shader,
      loc("uCal"),
      table ? [1, table.size, table.tiles, logRange] : [0, 0, 0, logRange],
    );
    setShaderVec4(gpu.shader, loc("uBlock"), [block.x0, block.y0, block.pitch, block.gridWidth]);
    setShaderVec4(gpu.shader, loc("uLayout"), [
      block.dataStartRow,
      block.depthWidth,
      block.depthHeight,
      block.depthRef,
    ]);
    setShaderVec4(gpu.shader, loc("uBits"), [
      block.bits[0],
      block.bits[1],
      block.bits[2],
      block.depthStartCell,
    ]);
    setShaderVec4(gpu.shader, loc("uProj"), [
      p.m00,
      Math.abs(p.m11),
      p.m02,
      p.m12 * Math.sign(p.m11 || 1),
    ]);
    loadGlFunctions().glGetIntegerv(GL.VIEWPORT, this.occluderViewport);
    setShaderVec4(
      gpu.shader,
      loc("uViewport"),
      Array.from(this.occluderViewport) as [number, number, number, number],
    );
    setShaderVec4(gpu.shader, loc("uEye"), [
      projection[0],
      projection[5],
      projection[8],
      projection[9],
    ]);
    const scale = Math.hypot(
      occluder.cameraToTracking[0],
      occluder.cameraToTracking[1],
      occluder.cameraToTracking[2],
    );
    setShaderVec4(gpu.shader, loc("uEyeDepth"), [
      projection[10],
      projection[14],
      occluder.biasCameraUnits * scale,
      0,
    ]);
    const cameraToEye = this.occluderEyeToCamera.fromArray(view as unknown as number[])
      .multiply(new THREE.Matrix4().fromArray(occluder.cameraToTracking as number[])).invert();
    rlFast.SetShaderValueMatrix(
      gpu.shader,
      loc("uEyeToCamera"),
      this.matrixForDraw(cameraToEye.elements),
    );
    setUiDepthMaskEnabled(true);
    setUiDepthTestEnabled(true);
    setUiColorMaskEnabled(false);
    setUiBackfaceCullingEnabled(false);
    try {
      rlFast.DrawMesh(
        this.uiPanelMesh.mesh,
        gpu.material,
        this.matrixForDraw(this.identityMatrix16),
      );
    } finally {
      setUiBackfaceCullingEnabled(true);
      setUiColorMaskEnabled(true);
    }
  }

  private disposeOccluderGpu() {
    const gpu = this.occluderGpu;
    if (!gpu) return;
    raylib.H.UnloadTexture(gpu.lut);
    if (gpu.table) raylib.H.UnloadTexture(gpu.table);
    raylib.H.UnloadShader(gpu.shader);
    this.occluderGpu = null;
  }

  constructor() {
    this.pathfinderText = PathfinderTextRenderer.createIfEnabled();
    this.textRenderer = this.pathfinderText ? "pathfinder" : "msdf";
    const requested = Deno.args.find((arg) => arg.startsWith("--text-renderer="))?.split("=")[1] ??
      Deno.env.get("PETPLAY_TEXT_RENDERER");
    if (requested === "glyph" || requested === "windfoil") this.setTextRenderer(requested);
    this.baseMaterial = raylib.H.LoadMaterialDefault();
    this.lightingShader = createLightingShader();
    this.unlitShader = createUnlitShader();
    this.uiPanelShader = createUiPanelShader();
    this.uiTextShader = createUiTextShader();
    this.uiPanelMesh = createNativeMesh(createUiQuadGeometryAsset()) ??
      (() => {
        throw new Error("Failed to create raylib UI quad mesh");
      })();
    this.uiMaterialBytes = cloneMaterialMaps(this.baseMaterial);
    this.uiMaterial = {
      shader: this.uiPanelShader.shader,
      maps: pointerAddress(this.uiMaterialBytes),
      params: [...this.baseMaterial.params] as [number, number, number, number],
    } as unknown as raylibBindings.Material;
    this.uiTextMaterialBytes = cloneMaterialMaps(this.baseMaterial);
    this.uiTextMaterial = {
      shader: this.uiTextShader.shader,
      maps: pointerAddress(this.uiTextMaterialBytes),
      params: [...this.baseMaterial.params] as [number, number, number, number],
    } as unknown as raylibBindings.Material;
    this.uiTextBatchShader = createUiTextBatchShader();
    this.uiTextBatchMaterialBytes = cloneMaterialMaps(this.baseMaterial);
    this.uiTextBatchMaterial = {
      shader: this.uiTextBatchShader.shader,
      maps: pointerAddress(this.uiTextBatchMaterialBytes),
      params: [...this.baseMaterial.params] as [number, number, number, number],
    } as unknown as raylibBindings.Material;
    this.uiPanelBatchShader = createUiPanelBatchShader();
    this.uiPanelBatchMaterialBytes = cloneMaterialMaps(this.baseMaterial);
    this.uiPanelBatchMaterial = {
      shader: this.uiPanelBatchShader.shader,
      maps: pointerAddress(this.uiPanelBatchMaterialBytes),
      params: [...this.baseMaterial.params] as [number, number, number, number],
    } as unknown as raylibBindings.Material;
    const uiAlbedo = readMaterialMap(
      this.uiMaterialBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
    );
    writeMaterialMap(
      this.uiMaterialBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
      {
        ...uiAlbedo,
        color: raylib.WHITE,
      },
    );
    // Decode and upload the static registry now rather than on first draw. The
    // display backplate logo is otherwise first drawn when a display is first
    // revealed, putting a 2084² PNG decode and upload inside that interaction.
    for (const textureId of Object.keys(UI_TEXTURE_PATHS)) {
      this.ensureUiTexture(textureId);
    }
  }

  private ensureUiTexture(textureId: string): raylibBindings.Texture2D | null {
    const existing = this.uiTextures.get(textureId);
    if (existing !== undefined) {
      return existing;
    }
    if (this.uiTextureLoadFailed.has(textureId)) {
      return null;
    }
    const emoji = emojiPng(textureId);
    const path: URL | string | undefined = UI_TEXTURE_PATHS[textureId] ??
      (textureId.startsWith("file:") ? textureId.slice("file:".length) : undefined);
    if (path === undefined && emoji === null) {
      this.uiTextureLoadFailed.add(textureId);
      LogChannel.log("webxrv2", `[webxr] unknown ui texture \`${textureId}\``);
      return null;
    }
    try {
      const bytes = emoji ?? Deno.readFileSync(path!);
      const image = raylib.H.LoadImageFromMemory(
        ".png",
        Deno.UnsafePointer.of(bytes) as Deno.PointerValue<number>,
        bytes.length,
      );
      const texture = raylib.H.LoadTextureFromImage(image);
      raylib.H.SetTextureFilter(
        texture,
        raylibBindings.TextureFilter.TEXTURE_FILTER_BILINEAR,
      );
      raylib.H.SetTextureWrap(texture, raylibBindings.TextureWrap.TEXTURE_WRAP_CLAMP);
      this.uiTextureSizes.set(textureId, [image.width, image.height]);
      raylib.H.UnloadImage(image);
      this.uiTextures.set(textureId, texture);
      if (textureId.startsWith("file:")) this.limitFileTextures();
      LogChannel.log(
        "webxrv2",
        `[webxr] ui texture \`${textureId}\` loaded ${image.width}x${image.height}`,
      );
      return texture;
    } catch (error) {
      this.uiTextureLoadFailed.add(textureId);
      LogChannel.log(
        "webxrv2",
        `[webxr] ui texture \`${textureId}\` load failed: ${String(error)}`,
      );
      return null;
    }
  }

  /** Pictures from files come and go (window previews); the oldest make room for new ones. */
  private limitFileTextures(): void {
    const files = [...this.uiTextures.keys()].filter((id) => id.startsWith("file:"));
    for (const id of files.slice(0, Math.max(0, files.length - MAX_FILE_TEXTURES))) {
      raylib.H.UnloadTexture(this.uiTextures.get(id)!);
      this.uiTextures.delete(id);
      this.uiTextureSizes.delete(id);
    }
  }

  private ensureMsdfAtlas(
    fontId: string = DEFAULT_MSDF_FONT,
  ): raylibBindings.Texture2D | null {
    const existing = this.uiMsdfAtlases.get(fontId);
    if (existing !== undefined) {
      return existing;
    }
    if (this.uiMsdfAtlasLoadFailed.has(fontId)) {
      return null;
    }
    const path = MSDF_ATLAS_PATHS[fontId];
    if (path === undefined) {
      this.uiMsdfAtlasLoadFailed.add(fontId);
      LogChannel.log("webxrv2", `[webxr] unknown msdf font \`${fontId}\``);
      return null;
    }
    try {
      const atlasBytes = Deno.readFileSync(path);
      const image = raylib.H.LoadImageFromMemory(
        ".png",
        Deno.UnsafePointer.of(atlasBytes) as Deno.PointerValue<number>,
        atlasBytes.length,
      );
      // three-msdf-text-utils uses texture.flipY=true; match that upload convention in raylib.
      const imageHandle = raylibBindings.Image.createPointer(image);
      raylib.H.ImageFlipVertical(imageHandle.pointer);
      const flippedImage = imageHandle.read();
      const texture = raylib.H.LoadTextureFromImage(flippedImage);
      raylib.H.SetTextureFilter(
        texture,
        raylibBindings.TextureFilter.TEXTURE_FILTER_BILINEAR,
      );
      raylib.H.SetTextureWrap(
        texture,
        raylibBindings.TextureWrap.TEXTURE_WRAP_CLAMP,
      );
      this.uiMsdfAtlasSizes.set(fontId, [flippedImage.width, flippedImage.height]);
      raylib.H.UnloadImage(flippedImage);
      this.uiMsdfAtlases.set(fontId, texture);
      LogChannel.log(
        "webxrv2",
        `[webxr] msdf atlas \`${fontId}\` loaded ${flippedImage.width}x${flippedImage.height}`,
      );
      return texture;
    } catch (error) {
      this.uiMsdfAtlasLoadFailed.add(fontId);
      LogChannel.log(
        "webxrv2",
        `[webxr] msdf atlas \`${fontId}\` load failed: ${String(error)}`,
      );
      return null;
    }
  }

  /**
   * `syncMs`: text-geometry interning plus CPU / `UploadMesh` / material work when `assets.geometries` / `assets.materials` lists carry updates.
   * `frameMs`: `DrawMesh` + UI at eye resolution (dominates when batch lists are ~empty every frame).
   */
  renderExtraction(
    extraction: ExtractionResult,
    background: [number, number, number, number],
    matrices?: {
      projectionMatrix: Float32Array;
      viewMatrix: Float32Array;
    },
    debugContext?: string,
    ui?: WebXRRaythreeUiSnapshot,
    options?: {
      skipAssetSync?: boolean;
      clear?: boolean;
      viewport?: { width: number; height: number };
    },
  ): {
    textGeometryBuilds: number;
    textBatchRebuilds: number;
    textBatchHits: number;
    textVerticesUploaded: number;
    syncMs: number;
    frameMs: number;
    prepMs: number;
    opaqueMs: number;
    xparentMs: number;
    uiMs: number;
    uiSortPrepMs: number;
    uiPanelsMs: number;
    uiTextMs: number;
    uiPanelCount: number;
    uiTextCount: number;
    uiPanelDrawn: number;
    uiTextDrawn: number;
    endMs: number;
    batchGeometries: number;
    batchMaterials: number;
  } {
    if (ui?.textRendering) this.setTextRenderer(ui.textRendering.renderer);
    this.work.textGeometryBuilds = 0;
    this.work.textBatchRebuilds = 0;
    this.work.textBatchHits = 0;
    this.work.textVerticesUploaded = 0;
    const t0 = performance.now();
    if (ui) this.uiTextGeometryInterner.intern(ui.texts);
    if (options?.skipAssetSync !== true) {
      this.syncAssets(extraction, debugContext);
    }
    const t1 = performance.now();
    const phases = this.renderFrame(
      extraction.frame,
      background,
      matrices,
      ui,
      options?.clear !== false,
      options?.viewport,
    );
    const t2 = performance.now();
    return {
      ...this.work,
      syncMs: t1 - t0,
      frameMs: t2 - t1,
      prepMs: phases.prepMs,
      opaqueMs: phases.opaqueMs,
      xparentMs: phases.xparentMs,
      uiMs: phases.uiMs,
      uiSortPrepMs: phases.uiSortPrepMs,
      uiPanelsMs: phases.uiPanelsMs,
      uiTextMs: phases.uiTextMs,
      uiPanelCount: phases.uiPanelCount,
      uiTextCount: phases.uiTextCount,
      uiPanelDrawn: phases.uiPanelDrawn,
      uiTextDrawn: phases.uiTextDrawn,
      endMs: phases.endMs,
      batchGeometries: extraction.assets.geometries.length,
      batchMaterials: extraction.assets.materials.length,
    };
  }

  /**
   * Draw only the UI pass of `ui` into the caller's bound, cleared render target (e.g. a native
   * panel overlay texture). Uses an isolated UI frame slot so it never collides with the stereo
   * eye pass's cached panel runs, and explicitly restores blend/depth/backface state.
   */
  renderUiOnly(
    ui: WebXRRaythreeUiSnapshot,
    matrices: { projectionMatrix: Float32Array; viewMatrix: Float32Array },
    viewport: { width: number; height: number },
  ): { panelDrawn: number; textDrawn: number } {
    if (ui.textRendering) this.setTextRenderer(ui.textRendering.renderer);
    this.uiTextGeometryInterner.intern(ui.texts);
    // Isolated pass: advance the panel-run cache slot so this pass cannot clobber the eye pass.
    this.uiFrame++;
    this.meshProjection.fromArray(matrices.projectionMatrix);
    this.sortMatrix.fromArray(matrices.viewMatrix as unknown as number[]);
    raylib.H.BeginMode3D(DEFAULT_RAYLIB_CAMERA);
    raylib.H.rlSetMatrixProjection(this.matrixForDraw(matrices.projectionMatrix));
    raylib.H.rlSetMatrixModelview(this.matrixForDraw(matrices.viewMatrix));
    setUiDepthMaskEnabled(false);
    setUiDepthTestEnabled(false);
    setUiBackfaceCullingEnabled(false);
    beginUiAlphaBlend();
    try {
      const phases = this.drawUiSnapshot(
        ui,
        matrices.viewMatrix,
        matrices.projectionMatrix,
        viewport,
      );
      return { panelDrawn: phases.panelDrawn, textDrawn: phases.textDrawn };
    } finally {
      raylib.H.EndBlendMode();
      setUiBackfaceCullingEnabled(true);
      setUiDepthTestEnabled(true);
      setUiDepthMaskEnabled(true);
      raylib.H.EndMode3D();
    }
  }

  /**
   * Draw only the specified mesh instances into the caller's bound render target (e.g. one eye of
   * a native stereo quad). Uses `beginUiAlphaBlend()` for translucent meshes (premultiplied alpha)
   * and optionally pre-fills depth with `depthPanels` so far bars of a grab-box hide behind its panel.
   */
  renderInstancesOnly(
    frame: RenderFrame,
    instances: RenderFrame["instances"],
    matrices: { projectionMatrix: Float32Array; viewMatrix: Float32Array },
    depthPanels?: readonly WebXRRaythreeUiPanelSnapshot[],
  ): number {
    applyLighting(this.lightingShader, frame);
    this.syncLightVolumes();
    this.meshProjection.fromArray(matrices.projectionMatrix);
    this.sortMatrix.fromArray(matrices.viewMatrix as unknown as number[]);
    let drawn = 0;
    raylib.H.BeginMode3D(DEFAULT_RAYLIB_CAMERA);
    raylib.H.rlSetMatrixProjection(this.matrixForDraw(matrices.projectionMatrix));
    raylib.H.rlSetMatrixModelview(this.matrixForDraw(matrices.viewMatrix));
    try {
      if (depthPanels && depthPanels.length > 0) {
        this.uiMvpP.fromArray(matrices.projectionMatrix as unknown as number[]);
        this.uiMvpV.fromArray(matrices.viewMatrix as unknown as number[]);
        this.uiMvpPV.copy(this.uiMvpP).multiply(this.uiMvpV);
        this.uiDepthPanels.length = 0;
        for (const panel of depthPanels) this.uiDepthPanels.push(panel);
        this.writeUiDepth();
      }
      const transparent: typeof instances = [];
      for (const instance of instances) {
        const nativeMesh = this.geometries.get(instance.geometryId);
        const nativeMaterial = this.materials.get(instance.materialId);
        if (!nativeMesh || !nativeMaterial) continue;
        if (nativeMaterial.transparent) {
          transparent.push(instance);
          continue;
        }
        this.drawInstance(nativeMesh, nativeMaterial, instance);
        drawn++;
      }
      if (transparent.length > 0) {
        transparent.sort((left, right) =>
          this.getInstanceViewDepth(right) - this.getInstanceViewDepth(left)
        );
        beginUiAlphaBlend();
        try {
          for (const instance of transparent) {
            this.drawInstance(
              this.geometries.get(instance.geometryId)!,
              this.materials.get(instance.materialId)!,
              instance,
            );
            drawn++;
          }
        } finally {
          raylib.H.EndBlendMode();
        }
      }
    } finally {
      raylib.H.EndMode3D();
    }
    return drawn;
  }

  /** Called on the GL owner; keep native caches warm during in-VR A/B switching. */
  setTextRenderer(renderer: "msdf" | "pathfinder" | "glyph" | "windfoil"): void {
    if (
      renderer !== "msdf" && renderer !== "pathfinder" && renderer !== "glyph" &&
      renderer !== "windfoil"
    ) throw new Error(`Unknown text renderer: ${renderer}`);
    if (renderer === "pathfinder" && this.pathfinderText === null) {
      this.pathfinderText = new PathfinderTextRenderer();
    }
    if (renderer === "glyph" && this.glyphText === null) {
      this.glyphText = new GlyphTextRenderer();
    }
    if (renderer === "windfoil" && this.windfoilText === null) {
      this.windfoilText = new PathfinderTextRenderer("windfoil");
    }
    this.textRenderer = renderer;
  }

  /** Programs of the loaded avatar; see avatarPlayer.ts. */
  avatarPrograms(): LocalMeshPrograms {
    return this.localPrograms ??= new LocalMeshPrograms();
  }

  /** Uploads what is new in the scene and lists the instances avatar programs draw; see avatarPlayer.ts. */
  avatarInstances(extraction: ExtractionResult): AvatarInstance[] {
    this.syncAssets(extraction);
    const found: AvatarInstance[] = [];
    for (const instance of extraction.frame.instances) {
      const key = this.materials.get(instance.materialId)?.program;
      const mesh = key ? this.geometries.get(instance.geometryId) : undefined;
      const program: MeshProgram | null = mesh ? this.avatarPrograms().resolve(key!) : null;
      if (program) {
        found.push({
          program,
          mesh: mesh!.mesh,
          world: instance.worldMatrix,
          probes: mesh!.avatarProbes ?? null,
        });
      }
    }
    return found;
  }

  dispose(): void {
    this.localPrograms?.dispose();
    this.pathfinderText?.dispose();
    this.glyphText?.dispose();
    this.windfoilText?.dispose();
    LogChannel.log(
      "webxrv2",
      `[webxr] raylib scene dispose: geometries=${this.geometries.size}`,
    );
    for (const geometry of this.geometries.values()) {
      this.unloadNativeMesh(geometry);
    }
    if (this.shadowGpu) {
      raylib.H.UnloadRenderTexture(this.shadowGpu.target);
      raylib.H.UnloadShader(this.shadowGpu.shader);
      this.shadowGpu = null;
    }
    for (const receiver of this.shadowReceivers.values()) raylib.H.UnloadShader(receiver.shader);
    this.shadowReceivers.clear();
    this.geometries.clear();
    if (this.volumeGpu) {
      raylib.H.UnloadTexture(this.volumeGpu.texture);
      this.volumeGpu = null;
    }
    this.geometryRevisions.clear();
    this.materials.clear();
    this.materialRevisions.clear();
    LogChannel.log(
      "webxrv2",
      `[webxr] raylib scene dispose: textMeshes=${this.uiTextMeshes.size}`,
    );
    for (const entry of this.uiTextMeshes.values()) {
      this.unloadNativeMesh(entry.mesh);
    }
    this.uiTextMeshes.clear();
    LogChannel.log(
      "webxrv2",
      "[webxr] raylib scene dispose: UI textures and meshes",
    );
    for (const texture of this.uiTextures.values()) {
      raylib.H.UnloadTexture(texture);
    }
    this.uiTextures.clear();
    this.uiTextureSizes.clear();
    if (this.uiMsdfAtlases.size > 0) {
      for (const texture of this.uiMsdfAtlases.values()) {
        raylib.H.UnloadTexture(texture);
      }
      this.uiMsdfAtlases.clear();
      this.uiMsdfAtlasSizes.clear();
      this.lastBatchedTextAtlasId = 0;
    }
    this.unloadNativeMesh(this.uiPanelMesh);
    for (const entry of this.uiTextBatchMeshes.values()) {
      this.unloadNativeMesh(entry.mesh);
    }
    this.uiTextBatchMeshes.clear();
    // Slots are filled by index (`??=`), so the array can have holes.
    for (const slot of this.uiPanelRunSlots) {
      if (slot != null && slot.mesh !== null) this.unloadNativeMesh(slot.mesh);
    }
    this.uiPanelRunSlots = [];
    for (const data of this.uiPanelFrameData) {
      if (data != null && data.texture !== null) raylib.H.UnloadTexture(data.texture);
    }
    this.uiPanelFrameData = [];
    LogChannel.log("webxrv2", "[webxr] raylib scene dispose: shaders");
    raylib.H.UnloadShader(this.uiTextShader.shader);
    raylib.H.UnloadShader(this.uiTextBatchShader.shader);
    raylib.H.UnloadShader(this.uiPanelShader.shader);
    raylib.H.UnloadShader(this.uiPanelBatchShader.shader);
    if (this.foregroundBlockGpu) {
      raylib.H.UnloadTexture(this.foregroundBlockGpu.lut);
      if (this.foregroundBlockGpu.table) raylib.H.UnloadTexture(this.foregroundBlockGpu.table);
      raylib.H.UnloadShader(this.foregroundBlockGpu.shader);
      this.foregroundBlockGpu = null;
    }
    this.disposeOccluderGpu();
    if (this.passthroughCutoutGpu) {
      raylib.H.UnloadShader(this.passthroughCutoutGpu.shader);
      this.passthroughCutoutGpu = null;
    }
    if (this.desktopSurfaceGpu) {
      raylib.H.UnloadShader(this.desktopSurfaceGpu.shader);
      this.desktopSurfaceGpu = null;
    }
    this.desktopUploader?.dispose();
    this.desktopUploader = null;
    if (this.foregroundGpu) {
      if (this.foregroundGpu.texture) raylib.H.UnloadTexture(this.foregroundGpu.texture);
      raylib.H.UnloadShader(this.foregroundGpu.shader);
      this.foregroundGpu = null;
    }
    raylib.H.UnloadShader(this.lightingShader.shader);
    raylib.H.UnloadShader(this.unlitShader.shader);
    LogChannel.log("webxrv2", "[webxr] raylib scene dispose: complete");
  }

  private syncAssets(
    extraction: ExtractionResult,
    debugContext?: string,
  ): void {
    let changedGeometryCount = 0;
    let changedMaterialCount = 0;

    for (const warning of extraction.warnings) {
      const key = `${warning.nodeId}:${warning.reason}`;
      if (this.loggedWarnings.has(key)) {
        continue;
      }
      this.loggedWarnings.add(key);
      debugLog(
        `warning node=${warning.nodeId} type=${warning.objectType} name=${
          warning.objectName || "<unnamed>"
        } reason=${warning.reason}`,
      );
    }

    for (const geometry of extraction.assets.geometries) {
      const previousRevision = this.geometryRevisions.get(geometry.id);
      if (previousRevision === geometry.revision) {
        continue;
      }
      changedGeometryCount++;
      const existing = this.geometries.get(geometry.id);
      if (existing !== undefined) {
        debugLog(
          `geometry unload ctx=${debugContext ?? "unknown"} id=${geometry.id} label=${
            geometry.debugLabel ?? "<unknown>"
          } rev=${previousRevision ?? "none"}->${geometry.revision}`,
        );
        this.unloadNativeMesh(existing);
        this.geometries.delete(geometry.id);
      }
      const nativeMesh = createNativeMesh(geometry);
      if (!nativeMesh) {
        if (!this.loggedSkippedGeometryIds.has(geometry.id)) {
          this.loggedSkippedGeometryIds.add(geometry.id);
          debugLog(
            `skipping geometry=${geometry.id} attrs=${describeGeometryAttributes(geometry)}`,
          );
        }
        continue;
      }
      this.geometries.set(geometry.id, nativeMesh);
      this.geometryRevisions.set(geometry.id, geometry.revision);
      debugLog(
        `geometry upload ctx=${debugContext ?? "unknown"} id=${geometry.id} label=${
          geometry.debugLabel ?? "<unknown>"
        } rev=${previousRevision ?? "none"}->${geometry.revision} attrs=${
          describeGeometryAttributes(geometry)
        }`,
      );
    }

    for (const material of extraction.assets.materials) {
      const previousRevision = this.materialRevisions.get(material.id);
      if (previousRevision === material.revision) {
        continue;
      }
      changedMaterialCount++;
      const native = createNativeMaterial(
        material,
        this.baseMaterial,
        this.lightingShader,
        this.unlitShader,
      );
      if (Deno.build.os === "linux" && material.debugLabel?.startsWith("PetPlayGL:")) {
        try {
          const key = material.debugLabel.slice(10), program = this.avatarPrograms().resolve(key);
          if (program) {
            native.program = key;
            native.queue = program.spec.queue;
          }
        } catch (e) {
          console.error("[mesh-program]", String(e));
        }
      }
      this.materials.set(material.id, native);
      this.materialRevisions.set(material.id, material.revision);
    }

    if (changedGeometryCount > 0 || changedMaterialCount > 0) {
      debugLog(
        `sync ctx=${
          debugContext ?? "unknown"
        } geometriesChanged=${changedGeometryCount} materialsChanged=${changedMaterialCount} instances=${extraction.frame.instances.length}`,
      );
    }
  }

  private passthroughCutoutGpu:
    | { shader: raylibBindings.Shader; material: raylibBindings.Material }
    | null = null;

  /** sRGB base colour (alpha = opacity) of a synced material. */
  getMaterialBaseColor(materialId: number): readonly [number, number, number, number] | null {
    return this.materials.get(materialId)?.baseColor ?? null;
  }
  private desktopUploader: DesktopTextureUploader | null = null;
  private drawDesktopSurfaces = false;
  /** Where lasers meet desktop surfaces, world space: painted into the picture, not drawn as dots. */
  private desktopCursors: (readonly [number, number, number])[] = [];
  private desktopSurfaceGpu:
    | {
      shader: raylibBindings.Shader;
      mapsBytes: Uint8Array;
      material: raylibBindings.Material;
      cropLoc: number;
      cursorLocs: number[];
      texSizeLoc: number;
      opacityLoc: number;
      cropBuf: Float32Array;
      cursorBuf: Float32Array;
      texSizeBuf: Float32Array;
      opacityBuf: Float32Array;
    }
    | null = null;

  setDrawDesktopSurfaces(enabled: boolean): void {
    this.drawDesktopSurfaces = enabled;
  }

  getDesktopUploadStats(): { uploadCount: number; lastUploadMs: number; width: number; height: number } | null {
    if (!this.desktopUploader) return null;
    const dim = this.desktopUploader.getDimensions();
    return {
      uploadCount: this.desktopUploader.uploadCount,
      lastUploadMs: this.desktopUploader.lastUploadMs,
      width: dim.width,
      height: dim.height,
    };
  }

  /** Takes over the desktop's pixels if there are new ones, without asking for more. */
  takeDesktopPixels(): boolean {
    this.desktopUploader ??= new DesktopTextureUploader();
    return this.desktopUploader.update(false);
  }

  private ensureDesktopSurfaceGpu() {
    if (this.desktopSurfaceGpu) return this.desktopSurfaceGpu;
    const vert = `#version 330
in vec3 vertexPosition;
in vec2 vertexTexCoord;
uniform mat4 mvp;
uniform mat4 matModel;
out vec2 fragTexCoord;
out vec3 fragWorld;
void main() {
  fragTexCoord = vertexTexCoord;
  fragWorld = (matModel * vec4(vertexPosition, 1.0)).xyz;
  gl_Position = mvp * vec4(vertexPosition, 1.0);
}`;
    const frag = `#version 330
in vec2 fragTexCoord;
in vec3 fragWorld;
uniform sampler2D texture0;
uniform vec4 uCrop;
uniform vec4 uCursor0;
uniform vec4 uCursor1;
uniform vec2 uTexSize;
uniform float uOpacity;
out vec4 finalColor;

// Fast 5-tap Catmull-Rom bicubic (Jimenez / Filmic SMAA): much crisper than bilinear near 1:1.
vec3 sampleCatmullRom(sampler2D tex, vec2 uv, vec2 texSize) {
  vec2 pos = uv * texSize;
  vec2 tc1 = floor(pos - 0.5) + 0.5;
  vec2 f = pos - tc1;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = f2 - 0.5 * (f3 + f);
  vec2 w1 = 1.5 * f3 - 2.5 * f2 + 1.0;
  vec2 w3 = 0.5 * (f3 - f2);
  vec2 w2 = 1.0 - w0 - w1 - w3;
  vec2 w12 = w1 + w2;
  vec2 tc0 = (tc1 - 1.0) / texSize;
  vec2 tc3 = (tc1 + 2.0) / texSize;
  vec2 tc12 = (tc1 + w2 / w12) / texSize;
  vec3 result = vec3(0.0);
  result += textureLod(tex, vec2(tc12.x, tc0.y), 0.0).rgb * (w12.x * w0.y);
  result += textureLod(tex, vec2(tc0.x, tc12.y), 0.0).rgb * (w0.x * w12.y);
  result += textureLod(tex, vec2(tc12.x, tc12.y), 0.0).rgb * (w12.x * w12.y);
  result += textureLod(tex, vec2(tc3.x, tc12.y), 0.0).rgb * (w3.x * w12.y);
  result += textureLod(tex, vec2(tc12.x, tc3.y), 0.0).rgb * (w12.x * w3.y);
  float wSum = (w12.x * w0.y) + (w0.x * w12.y) + (w12.x * w12.y) + (w3.x * w12.y) + (w12.x * w3.y);
  return clamp(result / max(wSum, 1e-5), 0.0, 1.0);
}

// A white dot with a dark rim, the same number of desktop pixels at any distance.
vec3 paintCursor(vec3 rgb, vec4 cursor, float pixelsPerMetre) {
  if (cursor.w < 0.5) return rgb;
  float d = distance(fragWorld, cursor.xyz) * pixelsPerMetre;
  vec3 color = mix(vec3(1.0), vec3(0.0), smoothstep(5.0, 6.5, d));
  return mix(rgb, color, 1.0 - smoothstep(6.2, 7.2, d));
}

void main() {
  vec2 wsUv = uCrop.xy + vec2(fragTexCoord.x, 1.0 - fragTexCoord.y) * uCrop.zw;
  // Estimate texel footprint: use bicubic when magnified / near 1:1, and hardware
  // trilinear + 16x anisotropic mipmaps when minified at distance or steep angles.
  vec2 dx = dFdx(wsUv * uTexSize);
  vec2 dy = dFdy(wsUv * uTexSize);
  float footprint = max(length(dx), length(dy));
  float mipBlend = smoothstep(0.95, 1.45, footprint);
  vec3 rgbAniso = texture(texture0, wsUv).rgb;
  vec3 rgb = mipBlend < 0.99
    ? mix(sampleCatmullRom(texture0, wsUv, uTexSize), rgbAniso, mipBlend)
    : rgbAniso;
  // Mild Contrast Adaptive Sharpening (CAS) to recover text crispness across the 2nd resample.
  vec2 px = 1.0 / uTexSize;
  vec3 n = texture(texture0, wsUv + vec2(0.0, -px.y)).rgb;
  vec3 s = texture(texture0, wsUv + vec2(0.0, px.y)).rgb;
  vec3 e = texture(texture0, wsUv + vec2(px.x, 0.0)).rgb;
  vec3 w = texture(texture0, wsUv + vec2(-px.x, 0.0)).rgb;
  vec3 mn = min(rgb, min(min(n, s), min(e, w)));
  vec3 mx = max(rgb, max(max(n, s), max(e, w)));
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
  vec3 weight = amp * (-0.16);
  rgb = clamp((rgb + (n + s + e + w) * weight) / (1.0 + 4.0 * weight), 0.0, 1.0);
  float pixelsPerMetre = length(dx) / max(length(dFdx(fragWorld)), 1e-9);
  rgb = paintCursor(rgb, uCursor0, pixelsPerMetre);
  rgb = paintCursor(rgb, uCursor1, pixelsPerMetre);
  finalColor = vec4(rgb, uOpacity);
}`;
    const shader = raylib.H.LoadShaderFromMemory(vert, frag);
    if (shader.id === this.baseMaterial.shader.id) {
      throw new Error("Desktop surface shader failed to compile");
    }
    const mapsBytes = cloneMaterialMaps(this.baseMaterial);
    const material = {
      shader,
      maps: pointerAddress(mapsBytes),
      params: [...this.baseMaterial.params] as [number, number, number, number],
    } as unknown as raylibBindings.Material;
    this.desktopSurfaceGpu = {
      shader,
      mapsBytes,
      material,
      cropLoc: raylib.H.GetShaderLocation(shader, "uCrop"),
      cursorLocs: ["uCursor0", "uCursor1"].map((name) =>
        raylib.H.GetShaderLocation(shader, name)
      ),
      texSizeLoc: raylib.H.GetShaderLocation(shader, "uTexSize"),
      opacityLoc: raylib.H.GetShaderLocation(shader, "uOpacity"),
      cropBuf: new Float32Array(4),
      cursorBuf: new Float32Array(4),
      texSizeBuf: new Float32Array(2),
      opacityBuf: new Float32Array(1),
    };
    return this.desktopSurfaceGpu;
  }

  private drawDesktopSurfaceInstance(
    nativeMesh: NativeMesh,
    instance: RenderFrame["instances"][number],
    surface: { crop: { x: number; y: number; width: number; height: number }; opacity: number },
  ): boolean {
    if (!this.desktopUploader) return false;
    const texId = this.desktopUploader.getTextureId();
    if (texId === 0) return false;
    const dim = this.desktopUploader.getDimensions();
    if (dim.width <= 0 || dim.height <= 0) return false;
    const gpu = this.ensureDesktopSurfaceGpu();
    gpu.cropBuf[0] = surface.crop.x;
    gpu.cropBuf[1] = surface.crop.y;
    gpu.cropBuf[2] = surface.crop.width;
    gpu.cropBuf[3] = surface.crop.height;
    gpu.texSizeBuf[0] = dim.width;
    gpu.texSizeBuf[1] = dim.height;
    gpu.opacityBuf[0] = surface.opacity ?? 1;

    if (gpu.cropLoc >= 0) {
      raylib.H.SetShaderValue(
        gpu.shader,
        gpu.cropLoc,
        Deno.UnsafePointer.of(gpu.cropBuf as unknown as BufferSource),
        raylib.ShaderUniformDataType.SHADER_UNIFORM_VEC4,
      );
    }
    gpu.cursorLocs.forEach((location, i) => {
      if (location < 0) return;
      const cursor = this.desktopCursors[i];
      gpu.cursorBuf.set(cursor ? [...cursor, 1] : [0, 0, 0, 0]);
      raylib.H.SetShaderValue(
        gpu.shader,
        location,
        Deno.UnsafePointer.of(gpu.cursorBuf as unknown as BufferSource),
        raylib.ShaderUniformDataType.SHADER_UNIFORM_VEC4,
      );
    });
    if (gpu.texSizeLoc >= 0) {
      raylib.H.SetShaderValue(
        gpu.shader,
        gpu.texSizeLoc,
        Deno.UnsafePointer.of(gpu.texSizeBuf as unknown as BufferSource),
        raylib.ShaderUniformDataType.SHADER_UNIFORM_VEC2,
      );
    }
    if (gpu.opacityLoc >= 0) {
      raylib.H.SetShaderValue(
        gpu.shader,
        gpu.opacityLoc,
        Deno.UnsafePointer.of(gpu.opacityBuf as unknown as BufferSource),
        raylib.ShaderUniformDataType.SHADER_UNIFORM_FLOAT,
      );
    }

    const albedo = readMaterialMap(
      gpu.mapsBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
    );
    writeMaterialMap(
      gpu.mapsBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
      {
        ...albedo,
        texture: {
          id: texId,
          width: dim.width,
          height: dim.height,
          mipmaps: 1,
          format: raylib.PixelFormat.PIXELFORMAT_UNCOMPRESSED_R8G8B8A8,
        },
        color: raylib.WHITE,
      },
    );
    setUiDepthTestEnabled(true);
    setUiDepthMaskEnabled(true);
    setUiBackfaceCullingEnabled(true);
    rlFast.DrawMesh(
      nativeMesh.mesh,
      gpu.material,
      this.matrixForDraw(instance.worldMatrix),
    );
    return true;
  }

  /** Screens remain holes even when the key sphere is nearer than their proxy geometry. */
  private drawPassthroughCutouts(frame: RenderFrame): void {
    const cutouts = frame.instances.filter((i) => {
      const ext = i as typeof i & { passthroughCutout?: boolean; desktopSurface?: unknown };
      return ext.passthroughCutout && !(this.drawDesktopSurfaces && ext.desktopSurface);
    });
    if (cutouts.length === 0) return;
    if (!this.passthroughCutoutGpu) {
      const shader = raylib.H.LoadShaderFromMemory(
        SHADOW_CASTER_VERTEX,
        "#version 330\nout vec4 finalColor; void main() { finalColor = vec4(0.0); }",
      );
      if (shader.id === this.baseMaterial.shader.id) {
        throw new Error("Passthrough cutout shader failed");
      }
      this.passthroughCutoutGpu = { shader, material: { ...this.baseMaterial, shader } };
    }
    const gl = loadGlFunctions(), blend = gl.glIsEnabled(GL.BLEND);
    setUiDepthMaskEnabled(false);
    setUiDepthTestEnabled(false);
    setUiBackfaceCullingEnabled(false);
    gl.glDisable(GL.BLEND);
    try {
      for (const instance of cutouts) {
        const mesh = this.geometries.get(instance.geometryId);
        if (mesh) {
          rlFast.DrawMesh(
            mesh.mesh,
            this.passthroughCutoutGpu.material,
            this.matrixForDraw(instance.worldMatrix),
          );
        }
      }
    } finally {
      if (blend) gl.glEnable(GL.BLEND);
      setUiDepthMaskEnabled(true);
      setUiDepthTestEnabled(true);
      setUiBackfaceCullingEnabled(true);
    }
  }

  private renderFrame(
    frame: RenderFrame,
    background: [number, number, number, number],
    matrices?: {
      projectionMatrix: Float32Array;
      viewMatrix: Float32Array;
    },
    ui?: WebXRRaythreeUiSnapshot,
    clear = true,
    viewport?: { width: number; height: number },
  ): {
    prepMs: number;
    opaqueMs: number;
    xparentMs: number;
    uiMs: number;
    uiSortPrepMs: number;
    uiPanelsMs: number;
    uiTextMs: number;
    uiPanelCount: number;
    uiTextCount: number;
    uiPanelDrawn: number;
    uiTextDrawn: number;
    endMs: number;
  } {
    const tPrep0 = performance.now();
    // Before anything draws to the caller's target: the shadow map has its own.
    this.renderShadowMap(frame);
    applyLighting(this.lightingShader, frame);
    this.syncLightVolumes();
    this.maybeLogProjectionSummary(frame);
    const viewMatrix = (matrices?.viewMatrix ?? frame.camera.viewMatrix) as Float32Array;
    const projectionMatrix = (matrices?.projectionMatrix ??
      frame.camera.projectionMatrix) as Float32Array;
    this.meshProjection.fromArray(projectionMatrix);
    this.sortMatrix.fromArray(viewMatrix as unknown as number[]);
    const scratch = this.transparentInstanceScratch;
    scratch.length = 0;
    for (let i = 0; i < frame.instances.length; i++) {
      const inst = frame.instances[i]!;
      if (
        this.materials.get(inst.materialId)?.transparent === true &&
        !inst.hudOverUi
      ) {
        scratch.push(inst);
      }
    }
    // Avatar materials keep Unity's order: by render queue, then far to near. Everything else is queue 3000.
    scratch.sort((left, right) =>
      (this.materials.get(left.materialId)?.queue ?? 3000) -
        (this.materials.get(right.materialId)?.queue ?? 3000) ||
      this.getInstanceViewDepth(right) - this.getInstanceViewDepth(left)
    );
    const transparentInstances = scratch;

    if (clear) raylib.H.ClearBackground(toRaylibColor(background));
    raylib.H.BeginMode3D(DEFAULT_RAYLIB_CAMERA);
    raylib.H.rlSetMatrixProjection(
      this.matrixForDraw(
        (matrices?.projectionMatrix ??
          frame.camera.projectionMatrix) as ArrayLike<number>,
      ),
    );
    raylib.H.rlSetMatrixModelview(
      this.matrixForDraw(viewMatrix),
    );
    this.drawDepthForeground(projectionMatrix, viewMatrix);
    if (this.occluder && !this.occluderError) {
      try {
        this.drawDepthOccluder(projectionMatrix, viewMatrix);
      } catch (error) {
        // Never take the eye down with it: drop occlusion and report.
        this.occluderError = error instanceof Error ? error.message : String(error);
        LogChannel.error("webxrv2", `[webxr] VR occluder disabled: ${this.occluderError}`);
      }
    }
    const tPrep1 = performance.now();

    let drewDesktopSurfaces = false;
    this.desktopCursors = this.drawDesktopSurfaces ? desktopCursorPoints(frame.instances) : [];
    for (const instance of frame.instances) {
      const nativeMesh = this.geometries.get(instance.geometryId);
      const nativeMaterial = this.materials.get(instance.materialId);
      if (!nativeMesh || !nativeMaterial || instance.hudOverUi) {
        continue;
      }
      const ext = instance as typeof instance & {
        passthroughKey?: boolean;
        desktopSurface?: {
          crop: { x: number; y: number; width: number; height: number };
          opacity: number;
        };
      };
      if (this.drawDesktopSurfaces && ext.desktopSurface) {
        if (this.drawDesktopSurfaceInstance(nativeMesh, instance, ext.desktopSurface)) {
          drewDesktopSurfaces = true;
          continue;
        }
      }
      if (nativeMaterial.transparent) {
        continue;
      }

      this.drawInstance(nativeMesh, nativeMaterial, instance);
      if (ext.passthroughKey) {
        this.drawPassthroughCutouts(frame);
      }
    }
    // Without a picture to paint into, the dots are drawn after all.
    if (!drewDesktopSurfaces) this.desktopCursors = [];
    const tOpq1 = performance.now();

    beginUiAlphaBlend();
    for (const instance of transparentInstances) {
      const nativeMesh = this.geometries.get(instance.geometryId);
      const nativeMaterial = this.materials.get(instance.materialId);
      if (!nativeMesh || !nativeMaterial) {
        continue;
      }

      this.drawInstance(nativeMesh, nativeMaterial, instance);
    }
    const tXpr1 = performance.now();
    let uiSortPrepMs = 0;
    let uiPanelsMs = 0;
    let uiTextMs = 0;
    let uiPanelCount = 0;
    let uiTextCount = 0;
    let uiPanelDrawn = 0;
    let uiTextDrawn = 0;
    let hasHudOverUi = false;
    for (let i = 0; i < frame.instances.length; i++) {
      if (frame.instances[i]!.hudOverUi) {
        hasHudOverUi = true;
        break;
      }
    }
    if (ui !== undefined) {
      setUiDepthMaskEnabled(false);
      setUiDepthTestEnabled(
        this.uiBehindMeshes || this.foreground != null || drewDesktopSurfaces,
      );
      setUiBackfaceCullingEnabled(false);
      beginUiAlphaBlend();
      try {
        const uiPhases = this.drawUiSnapshot(ui, viewMatrix, projectionMatrix, viewport);
        uiSortPrepMs = uiPhases.sortPrepMs;
        uiPanelsMs = uiPhases.panelsMs;
        uiTextMs = uiPhases.textMs;
        uiPanelCount = uiPhases.panelCount;
        uiTextCount = uiPhases.textCount;
        uiPanelDrawn = uiPhases.panelDrawn;
        uiTextDrawn = uiPhases.textDrawn;
      } finally {
        raylib.H.EndBlendMode();
        setUiBackfaceCullingEnabled(true);
        setUiDepthTestEnabled(true);
        setUiDepthMaskEnabled(true);
      }
      if (hasHudOverUi) {
        this.writeUiDepth();
      }
    }
    if (hasHudOverUi) {
      beginUiAlphaBlend();
      try {
        this.drawHudOverUiInstances(frame);
      } finally {
        raylib.H.EndBlendMode();
      }
    }
    const tUi1 = performance.now();
    raylib.H.EndBlendMode();

    raylib.H.EndMode3D();
    const tEnd1 = performance.now();
    return {
      prepMs: tPrep1 - tPrep0,
      opaqueMs: tOpq1 - tPrep1,
      xparentMs: tXpr1 - tOpq1,
      uiMs: tUi1 - tXpr1,
      uiSortPrepMs,
      uiPanelsMs,
      uiTextMs,
      uiPanelCount,
      uiTextCount,
      uiPanelDrawn,
      uiTextDrawn,
      endMs: tEnd1 - tUi1,
    };
  }

  /**
   * Renders uikit with one `DrawMesh` + many uniform sets per panel (and one draw per text mesh).
   * Hitting sub‑millisecond UI time at native res needs far fewer draw calls (instanced or packed
   * instance buffer + one draw; possibly lighter fragment work), not only halving per-eye work.
   */
  private drawUiSnapshot(
    ui: WebXRRaythreeUiSnapshot,
    viewMatrix: Float32Array,
    projectionMatrix: Float32Array,
    viewport?: { width: number; height: number },
  ): {
    sortPrepMs: number;
    panelsMs: number;
    textMs: number;
    panelCount: number;
    textCount: number;
    panelDrawn: number;
    textDrawn: number;
  } {
    const t0 = performance.now();
    this.uiMvpP.fromArray(projectionMatrix as unknown as number[]);
    this.uiMvpV.fromArray(viewMatrix as unknown as number[]);
    this.uiMvpPV.copy(this.uiMvpP).multiply(this.uiMvpV);

    if (this.uiPanelDepths.length < ui.panels.length) {
      this.uiPanelDepths = new Float64Array(ui.panels.length * 2);
    }
    if (this.uiTextDepths.length < ui.texts.length) {
      this.uiTextDepths = new Float64Array(ui.texts.length * 2);
    }
    const panelDepths = this.uiPanelDepths;
    const textDepths = this.uiTextDepths;
    const panels = this.sortUiByDepth(ui.panels, panelDepths, (left, right) => {
      if (left.renderOrder !== right.renderOrder) {
        return left.renderOrder - right.renderOrder;
      }
      const orderDifference = compareUiOrderInfo(
        left.orderInfo,
        right.orderInfo,
      );
      if (orderDifference !== 0) {
        return orderDifference;
      }
      return left.instanceIndex - right.instanceIndex;
    });
    const texts = this.sortUiByDepth(ui.texts, textDepths, null);

    // Group by uikit root and draw the roots back to front (`uiRootDrawOrder`).
    //
    // The UI pass runs with the depth test off, so layering is draw order alone.
    // uikit's ordering is only meaningful *within* a root: every panel reports
    // order info 0/0/0/0 and `instanceIndex` is merely the slot uikit allocated,
    // so two roots at different depths — a keyboard and the wrist overlay —
    // interleave arbitrarily and the further one can paint over the nearer.
    // Sorting roots by view depth restores the one guarantee that matters
    // between them, while uikit's order still decides everything inside one.
    const rootOrder = new Map<number, { depth: number; count: number }>();
    for (let i = 0; i < ui.panels.length; i++) {
      const panel = ui.panels[i]!;
      const entry = rootOrder.get(panel.rootIndex) ?? { depth: 0, count: 0 };
      entry.depth += panelDepths[i]!;
      entry.count += 1;
      rootOrder.set(panel.rootIndex, entry);
    }
    // A root may legitimately have text or images and no panels (the display
    // backplate's logo sits in a transparent container); left out here, it
    // would never be drawn at all.
    for (let i = 0; i < texts.length; i++) {
      const text = texts[i]!;
      if (rootOrder.has(text.rootIndex)) continue;
      rootOrder.set(text.rootIndex, { depth: textDepths[i]!, count: 1 });
    }
    for (const image of ui.images ?? []) {
      if (rootOrder.has(image.rootIndex)) continue;
      rootOrder.set(image.rootIndex, {
        depth: this.getWorldMatrixViewDepth(image.worldMatrix),
        count: 1,
      });
    }
    // Mean depth of a root's panels: they are near-coplanar in practice, so this
    // is stable, and it avoids one stray element deciding a whole root's layer.
    // Single-sided roots seen from behind are not drawn at all.
    if (ui.surfaces) {
      const v = viewMatrix;
      // Camera position in world space: -Rᵀt of the (column-major) view matrix.
      const cx = -(v[0]! * v[12]! + v[1]! * v[13]! + v[2]! * v[14]!);
      const cy = -(v[4]! * v[12]! + v[5]! * v[13]! + v[6]! * v[14]!);
      const cz = -(v[8]! * v[12]! + v[9]! * v[13]! + v[10]! * v[14]!);
      for (const surface of ui.surfaces) {
        if (!surface.singleSided) continue;
        const m = surface.worldMatrix;
        // Front normal = X axis × Y axis (the Z column may carry no scale).
        const nx = m[1]! * m[6]! - m[2]! * m[5]!;
        const ny = m[2]! * m[4]! - m[0]! * m[6]!;
        const nz = m[0]! * m[5]! - m[1]! * m[4]!;
        const facing = nx * (cx - m[12]!) + ny * (cy - m[13]!) + nz * (cz - m[14]!);
        if (facing < 0) rootOrder.delete(surface.rootIndex);
      }
    }
    const rootsInOrder = uiRootDrawOrder(
      new Map(
        [...rootOrder].map(([root, { depth, count }]) => [root, depth / Math.max(count, 1)]),
      ),
      ui.surfaces,
    );

    const panelsByRoot = new Map<number, typeof panels>();
    for (const panel of panels) {
      const group = panelsByRoot.get(panel.rootIndex) ?? [];
      group.push(panel);
      panelsByRoot.set(panel.rootIndex, group);
    }
    this.uiDepthPanels.length = 0;
    if (ui.surfaces && ui.surfaces.length > 0) {
      const coveredRoots = new Set<number>();
      for (const surface of ui.surfaces) {
        coveredRoots.add(surface.rootIndex);
        if (surface.depthPanelIndex !== undefined) {
          const panel = ui.panels[surface.depthPanelIndex];
          if (panel != null) this.uiDepthPanels.push(panel);
        }
      }
      for (const [rootIndex, rootPanels] of panelsByRoot) {
        if (coveredRoots.has(rootIndex)) continue;
        const background = rootPanels.find(
          (panel) => (panel.data[UI_PANEL_DATA.OPACITY] ?? 0) >= UI_DEPTH_MIN_OPACITY,
        );
        if (background != null) this.uiDepthPanels.push(background);
      }
    } else {
      for (const rootPanels of panelsByRoot.values()) {
        // Sorted back to front within the root, so this is its background (a card, the wrist square).
        const background = rootPanels.find(
          (panel) => (panel.data[UI_PANEL_DATA.OPACITY] ?? 0) >= UI_DEPTH_MIN_OPACITY,
        );
        if (background != null) this.uiDepthPanels.push(background);
      }
    }
    if (ui.depthOnlyPanels) {
      for (const panel of ui.depthOnlyPanels) this.uiDepthPanels.push(panel);
    }
    const textsByRoot = new Map<number, typeof texts>();
    for (const text of texts) {
      const group = textsByRoot.get(text.rootIndex) ?? [];
      group.push(text);
      textsByRoot.set(text.rootIndex, group);
    }
    const imagesByRoot = new Map<number, WebXRRaythreeUiSnapshot["images"]>();
    for (const image of ui.images ?? []) {
      const group = imagesByRoot.get(image.rootIndex) ?? [];
      group.push(image);
      imagesByRoot.set(image.rootIndex, group);
    }
    const t1 = performance.now();

    if (
      WEBXR_RAYTHREE_UI_PANEL_FORCE_UNBATCHED &&
      !this.loggedUiPanelForceUnbatchedOnce
    ) {
      this.loggedUiPanelForceUnbatchedOnce = true;
      LogChannel.log(
        "webxrv2",
        "[webxr] UI panels: force-unbatched (per-panel drawUiPanel); batch path skipped. " +
          "Remove --webxr-raythree-ui-panel-force-unbatched=1 to re-test batching.",
      );
    }

    // Each root is drawn complete — panels, its images, then its text — before
    // the next one starts. Drawing all panels then all text globally would let a
    // far root's labels land on a near root's panels.
    let panelDrawn = 0;
    let textDrawn = 0;
    let panelsMs = 0;
    let textMs = 0;
    const ops: UiDrawOp[] = [];
    const panelOp = (panels: WebXRRaythreeUiPanelSnapshot[]) => {
      if (panels.length > 0) {
        ops.push({ kind: "panels", panels, drawn: [], rowOffset: 0, slot: null });
      }
    };
    /** From this one on, nothing hides them. */
    let firstOnTop = Infinity;
    for (const { rootIndex, sortOrder } of rootsInOrder) {
      if (sortOrder > 0) firstOnTop = Math.min(firstOnTop, ops.length);
      const rootPanels = panelsByRoot.get(rootIndex) ?? [];
      const rootImages = imagesByRoot.get(rootIndex) ?? [];
      const rootTexts = textsByRoot.get(rootIndex) ?? [];

      if (rootImages.length > 0) {
        // Placing an image in the draw order by sort key does not work: uikit
        // gives every panel the same order info and layers them by
        // `instanceIndex`, while `Content` — which an image rides on — reports a
        // higher elementType and would sort above every panel. There is no key
        // meaning "just behind this tile's contents".
        //
        // What *is* known is geometric: an image fills one panel's rectangle. So
        // match each image to that panel and draw it immediately afterwards. The
        // tile's background paints first, the image covers it, and the tile's
        // children draw on top — exactly what a fill should do.
        // Keep batching on either side of an image. The previous implementation
        // disabled batching for the whole root as soon as it contained one
        // image, turning a wallpaper into dozens of native draw calls per eye.
        // A batch boundary immediately after the matching panel preserves the
        // exact same ordering while retaining almost all of the batching win.
        const pendingImages = rootImages.map((item) => ({ item, placed: false }));
        let runStart = 0;
        for (let panelIndex = 0; panelIndex < rootPanels.length; panelIndex++) {
          const panel = rootPanels[panelIndex]!;
          const matchingImages = [] as typeof pendingImages;
          for (const pending of pendingImages) {
            if (pending.placed || !panelMatchesImage(panel, pending.item)) {
              continue;
            }
            pending.placed = true;
            matchingImages.push(pending);
          }
          if (matchingImages.length === 0) {
            continue;
          }
          panelOp(rootPanels.slice(runStart, panelIndex + 1));
          runStart = panelIndex + 1;
          for (const pending of matchingImages) {
            ops.push({ kind: "image", image: pending.item });
          }
        }
        panelOp(rootPanels.slice(runStart));
        // An image matching no panel still draws, on top, rather than vanishing
        // silently — a visible wrong result beats an invisible one.
        for (const pending of pendingImages) {
          if (!pending.placed) {
            ops.push({ kind: "image", image: pending.item });
          }
        }
      } else {
        panelOp(rootPanels);
      }
      ops.push({ kind: "texts", texts: rootTexts });
    }

    const panelsStart = performance.now();
    this.prepareUiPanelRuns(ops);
    panelsMs += performance.now() - panelsStart;
    const glyphViewport = viewport != null && viewport.width > 0 && viewport.height > 0
      ? viewport
      : this.textRenderer === "glyph" && this.glyphText != null
      ? this.glyphText.readViewport()
      : null;
    const glyphFastPass = glyphViewport != null
      ? {
        width: glyphViewport.width,
        height: glyphViewport.height,
        restoreDepthTest: this.foreground != null,
      }
      : { restoreDepthTest: this.foreground != null };
    for (const [index, op] of ops.entries()) {
      if (index === firstOnTop) {
        setUiDepthTestEnabled(false);
        glyphFastPass.restoreDepthTest = false;
      }
      if (op.kind === "panels") {
        const start = performance.now();
        panelDrawn += this.drawUiPanelOp(op, this.uiMvpPV);
        panelsMs += performance.now() - start;
        continue;
      }
      if (op.kind === "image") {
        const start = performance.now();
        this.drawUiImage(op.image, this.uiMvpPV);
        panelsMs += performance.now() - start;
        continue;
      }
      const rootTexts = op.texts;
      const textStart = performance.now();
      const vectorDrawn = this.textRenderer === "pathfinder"
        ? this.pathfinderText?.draw(rootTexts, this.uiMvpPV)
        : this.textRenderer === "glyph"
        ? this.glyphText?.draw(
          rootTexts,
          this.uiMvpPV,
          ui.textRendering,
          glyphFastPass,
        )
        : this.textRenderer === "windfoil"
        ? this.windfoilText?.draw(rootTexts, this.uiMvpPV, ui.textRendering)
        : null;
      if (vectorDrawn != null) {
        textDrawn += vectorDrawn;
        textMs += performance.now() - textStart;
        continue;
      }
      // One batch per font within the root: a batch binds a single atlas, so
      // runs from different fonts cannot share one. Grouping keeps batching in
      // play once icons are on screen.
      const textsByFont = new Map<string, typeof rootTexts>();
      for (const text of rootTexts) {
        const fontId = text.font ?? DEFAULT_MSDF_FONT;
        const group = textsByFont.get(fontId) ?? [];
        group.push(text);
        textsByFont.set(fontId, group);
      }
      for (const [fontId, group] of textsByFont) {
        const textBatched = this.tryDrawUiTextBatched(group, this.uiMvpPV, fontId);
        if (textBatched === null) {
          for (const text of group) {
            if (this.drawUiText(text, this.uiMvpPV)) {
              textDrawn++;
            }
          }
        } else {
          textDrawn += textBatched;
        }
      }
      textMs += performance.now() - textStart;
    }

    const t3 = performance.now();

    if (ui.texts.length > 0 && !this.loggedTextCounts.has(ui.texts.length)) {
      this.loggedTextCounts.add(ui.texts.length);
      debugLog(`ui text snapshot count=${ui.texts.length} renderer=billboard`);
    }

    return {
      sortPrepMs: t1 - t0,
      panelsMs,
      textMs,
      panelCount: ui.panels.length,
      textCount: ui.texts.length,
      panelDrawn,
      textDrawn,
    };
  }

  private setUiShaderMvp(
    shader: raylibBindings.Shader,
    mvpLoc: number,
    projView: THREE.Matrix4,
    world: ArrayLike<number>,
  ): void {
    if (mvpLoc < 0) {
      return;
    }
    const worldEl = this.uiMvpW.elements;
    for (let i = 0; i < 16; i++) {
      worldEl[i] = Number(world[i]);
    }
    this.uiMvp.copy(projView).multiply(this.uiMvpW);
    rlFast.SetShaderValueMatrix(
      shader,
      mvpLoc,
      this.matrixForDraw(this.uiMvp.elements),
    );
  }

  private isUikitPanelCulled(panel: WebXRRaythreeUiPanelSnapshot): boolean {
    const width = Math.max(0, Number(panel.data[14] ?? 0));
    const height = Math.max(0, Number(panel.data[15] ?? 0));
    if (width <= 0 || height <= 0) {
      return true;
    }
    let wsum = 0;
    for (let j = 0; j < 16; j++) {
      wsum += Math.abs(panel.worldMatrix[j] ?? 0);
    }
    if (wsum < 1e-8) {
      return true;
    }
    const borderTop = Math.max(0, Number(panel.data[0] ?? 0));
    const borderRight = Math.max(0, Number(panel.data[1] ?? 0));
    const borderBottom = Math.max(0, Number(panel.data[2] ?? 0));
    const borderLeft = Math.max(0, Number(panel.data[3] ?? 0));
    const bgA = panel.data[7] ?? 0;
    const brdA = panel.data[12] ?? 0;
    if (
      bgA <= 1e-4 &&
      (brdA <= 1e-4 ||
        (borderTop <= 0 && borderRight <= 0 && borderBottom <= 0 &&
          borderLeft <= 0))
    ) {
      return true;
    }
    return false;
  }

  /** @returns `true` if a panel quad was submitted to the GPU. */
  private drawUiPanel(
    panel: WebXRRaythreeUiSnapshot["panels"][number],
    projView: THREE.Matrix4,
  ): boolean {
    if (this.isUikitPanelCulled(panel)) {
      return false;
    }
    const width = Math.max(0, Number(panel.data[14] ?? 0));
    const height = Math.max(0, Number(panel.data[15] ?? 0));
    const borderTop = Math.max(0, Number(panel.data[0] ?? 0));
    const borderRight = Math.max(0, Number(panel.data[1] ?? 0));
    const borderBottom = Math.max(0, Number(panel.data[2] ?? 0));
    const borderLeft = Math.max(0, Number(panel.data[3] ?? 0));
    const backgroundColor = readUiColor(panel.data, 4);
    const borderColor = readUiColor(panel.data, 9);
    setShaderVec4(
      this.uiPanelShader.shader,
      this.uiPanelShader.backgroundColorLoc,
      toShaderColor(backgroundColor),
    );
    setShaderVec4(
      this.uiPanelShader.shader,
      this.uiPanelShader.borderColorLoc,
      toShaderColor(borderColor),
    );
    setShaderVec4(
      this.uiPanelShader.shader,
      this.uiPanelShader.borderSizeLoc,
      [borderTop, borderRight, borderBottom, borderLeft],
    );
    setShaderVec4(
      this.uiPanelShader.shader,
      this.uiPanelShader.borderRadiusLoc,
      unpackUiBorderRadius(panel.data[8] ?? 0),
    );
    // Shader uniforms persist between draws, so an ordinary panel has to clear
    // the flag or it would inherit the previous image's texture as its fill.
    setShaderFloat(this.uiPanelShader.shader, this.uiPanelShader.hasTextureLoc, 0);
    setShaderVec2(
      this.uiPanelShader.shader,
      this.uiPanelShader.dimensionsLoc,
      width,
      height,
    );
    setShaderFloat(
      this.uiPanelShader.shader,
      this.uiPanelShader.depthOffsetLoc,
      computeUiDepthOffset(panel.orderInfo, panel.instanceIndex),
    );
    if (this.uiPanelShader.worldLoc >= 0) {
      rlFast.SetShaderValueMatrix(
        this.uiPanelShader.shader,
        this.uiPanelShader.worldLoc,
        this.matrixForDraw(panel.worldMatrix),
      );
    }
    if (this.uiPanelShader.clippingLoc >= 0) {
      rlFast.SetShaderValueMatrix(
        this.uiPanelShader.shader,
        this.uiPanelShader.clippingLoc,
        this.matrixForDraw(panel.clipping),
      );
    }
    this.setUiShaderMvp(
      this.uiPanelShader.shader,
      this.uiPanelShader.mvpLoc,
      projView,
      panel.worldMatrix,
    );
    this.drawUiQuad(panel.worldMatrix);
    return true;
  }

  /**
   * Draw one image as a rounded panel fill.
   *
   * Deliberately shares `uiPanelShader` with panels rather than having its own:
   * the corner SDF, border blend and clip are then literally the same code, so
   * an image's corner cannot diverge from a panel's as either evolves.
   *
   * @returns `true` if a quad was submitted.
   */
  private drawUiImage(
    image: WebXRRaythreeUiSnapshot["images"][number],
    projView: THREE.Matrix4,
  ): boolean {
    const opacity = image.opacity ?? 1;
    if (opacity <= 0) {
      return false;
    }
    const texture = this.ensureUiTexture(image.texture);
    if (texture === null) {
      return false;
    }
    const size = this.uiTextureSizes.get(image.texture) ?? [1, 1];

    const albedoMap = readMaterialMap(
      this.uiMaterialBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
    );
    writeMaterialMap(
      this.uiMaterialBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
      { ...albedoMap, texture, color: raylib.WHITE },
    );

    const radius = image.borderRadius ?? [0, 0, 0, 0];
    const [tintR, tintG, tintB] = parseHexRgb(image.tint);
    setShaderVec4(this.uiPanelShader.shader, this.uiPanelShader.backgroundColorLoc, [
      tintR,
      tintG,
      tintB,
      opacity,
    ]);
    setShaderVec4(this.uiPanelShader.shader, this.uiPanelShader.borderColorLoc, [0, 0, 0, 0]);
    setShaderVec4(this.uiPanelShader.shader, this.uiPanelShader.borderSizeLoc, [0, 0, 0, 0]);
    setShaderVec4(this.uiPanelShader.shader, this.uiPanelShader.borderRadiusLoc, [
      radius[0] / image.height,
      radius[1] / image.height,
      radius[2] / image.height,
      radius[3] / image.height,
    ]);
    setShaderVec2(
      this.uiPanelShader.shader,
      this.uiPanelShader.dimensionsLoc,
      image.width,
      image.height,
    );
    setShaderFloat(this.uiPanelShader.shader, this.uiPanelShader.hasTextureLoc, image.alphaMask ? 2 : 1);
    setShaderVec4(
      this.uiPanelShader.shader,
      this.uiPanelShader.uvTransformLoc,
      computeCoverUv(
        size[0],
        size[1],
        image.width,
        image.height,
        image.fit ?? "cover",
        image.focus ?? [0.5, 0.5],
      ),
    );

    setShaderFloat(this.uiPanelShader.shader, this.uiPanelShader.depthOffsetLoc, 0);

    // `Content` has already scaled the unit quad onto the laid-out box, so the
    // world matrix is used as-is; applying width/height again would square it.
    const world = image.worldMatrix;

    if (this.uiPanelShader.worldLoc >= 0) {
      rlFast.SetShaderValueMatrix(
        this.uiPanelShader.shader,
        this.uiPanelShader.worldLoc,
        this.matrixForDraw(world),
      );
    }
    if (this.uiPanelShader.clippingLoc >= 0) {
      // Images are not scroll-clipped yet, so use planes that never cut. The
      // uniform persists between draws, so leaving it unset would inherit the
      // previous panel's clip rect and silently erase the image.
      rlFast.SetShaderValueMatrix(
        this.uiPanelShader.shader,
        this.uiPanelShader.clippingLoc,
        this.matrixForDraw(UI_IMAGE_NO_CLIP),
      );
    }
    this.setUiShaderMvp(
      this.uiPanelShader.shader,
      this.uiPanelShader.mvpLoc,
      projView,
      world,
    );
    // Image fills are single quads with known CCW winding: cull the backface
    // so rear-mounted artwork (display backplate logo) never paints over the
    // front. Panels and text stay double-sided as before.
    setUiBackfaceCullingEnabled(true);
    try {
      this.drawUiQuad(world);
    } finally {
      setUiBackfaceCullingEnabled(false);
    }
    return true;
  }

  private drawUiQuad(
    worldMatrix: ArrayLike<number>,
  ): void {
    rlFast.DrawMesh(
      this.uiPanelMesh.mesh,
      this.uiMaterial,
      this.matrixForDraw(worldMatrix),
    );
  }

  /** @returns `true` if a text mesh was submitted to the GPU. */
  private drawUiText(
    text: WebXRRaythreeUiSnapshot["texts"][number],
    projView: THREE.Matrix4,
  ): boolean {
    if (text.text.length === 0 || text.color[3] <= 0 || text.geometry == null) {
      return false;
    }
    const fontId = text.font ?? DEFAULT_MSDF_FONT;
    const atlas = this.ensureMsdfAtlas(fontId);
    if (atlas === null) {
      return false;
    }
    const mesh = this.getUiTextMesh(text);
    if (mesh === null) {
      return false;
    }

    const albedoMap = readMaterialMap(
      this.uiTextMaterialBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
    );
    writeMaterialMap(
      this.uiTextMaterialBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
      { ...albedoMap, texture: atlas, color: raylib.WHITE },
    );

    const atlasSize = this.uiMsdfAtlasSizes.get(fontId) ?? [0, 0];

    // Same working-space -> sRGB conversion as `toShaderColor`; text color comes
    // from the same uikit/THREE.Color origin as panel color.
    setShaderVec4(this.uiTextShader.shader, this.uiTextShader.tintLoc, [
      linearToSrgbChannel(text.color[0]),
      linearToSrgbChannel(text.color[1]),
      linearToSrgbChannel(text.color[2]),
      text.color[3],
    ]);
    setShaderFloat(
      this.uiTextShader.shader,
      this.uiTextShader.pxRangeLoc,
      MSDF_PX_RANGE,
    );
    setShaderVec2(
      this.uiTextShader.shader,
      this.uiTextShader.atlasSizeLoc,
      atlasSize[0],
      atlasSize[1],
    );

    this.setUiShaderMvp(
      this.uiTextShader.shader,
      this.uiTextShader.mvpLoc,
      projView,
      text.worldMatrix,
    );
    rlFast.DrawMesh(
      mesh.mesh,
      this.uiTextMaterial,
      this.matrixForDraw(text.worldMatrix),
    );
    return true;
  }

  private getUiTextMesh(
    text: WebXRRaythreeUiSnapshot["texts"][number],
  ): NativeMesh | null {
    const geometry = text.geometry;
    if (geometry === undefined) return null;
    const key = createUiTextGeometryKey(text.text, geometry);
    maybeValidateMsdfGeometry(
      text.text,
      geometry,
      this.loggedTextGeometryValidation,
    );
    const existing = this.uiTextMeshes.get(key);
    if (existing !== undefined && existing.version === geometry.version) {
      return existing.mesh;
    }
    if (existing !== undefined) {
      this.unloadNativeMesh(existing.mesh);
      this.uiTextMeshes.delete(key);
    }
    const mesh = createNativeMeshFromMsdfBuffers(
      geometry.positions,
      geometry.uvs,
      geometry.indices,
      text.text,
    );
    if (mesh === null) return null;
    this.uiTextMeshes.set(key, { mesh, version: geometry.version });
    return mesh;
  }

  private maybeLogProjectionSummary(frame: RenderFrame): void {
    if (!WEBXR_RAYTHREE_DEBUG || frame.camera.type !== "perspective") {
      return;
    }
    const summary = [
      frame.camera.type,
      frame.camera.fovYRadians?.toFixed(4) ?? "na",
      frame.camera.projectionMatrix[0]?.toFixed(4) ?? "na",
      frame.camera.projectionMatrix[5]?.toFixed(4) ?? "na",
      frame.camera.near.toFixed(4),
      frame.camera.far.toFixed(4),
    ].join("|");
    if (this.loggedProjectionSummary.has(summary)) {
      return;
    }
    this.loggedProjectionSummary.add(summary);
    debugLog(
      `camera type=${frame.camera.type} fovY=${frame.camera.fovYRadians?.toFixed(4) ?? "na"} ` +
        `proj00=${frame.camera.projectionMatrix[0]?.toFixed(4) ?? "na"} ` +
        `proj11=${frame.camera.projectionMatrix[5]?.toFixed(4) ?? "na"} ` +
        `near=${frame.camera.near.toFixed(4)} far=${frame.camera.far.toFixed(4)}`,
    );
  }

  private drawNativeMesh(
    nativeMesh: NativeMesh,
    material: NativeMaterial,
    worldMatrix: ArrayLike<number>,
  ): void {
    if (material.program && nativeMesh.mesh.vaoId) {
      const program = this.avatarPrograms().resolve(material.program);
      if (program) {
        program.draw(
          nativeMesh.mesh,
          worldMatrix,
          this.sortMatrix,
          this.meshProjection,
          nativeMesh.avatarProbes,
        );
        return;
      }
    }
    const restoreDepthTest = !material.depthTest && this.foreground == null;
    const restoreDepthMask = !material.depthWrite;
    const restoreColorMask = !material.colorWrite;
    if (material.usesLighting && this.volumeGpu) {
      const slot = raylibBindings.MaterialMapIndex.MATERIAL_MAP_ROUGHNESS;
      const map = readMaterialMap(material.mapsBytes, slot);
      writeMaterialMap(material.mapsBytes, slot, { ...map, texture: this.volumeGpu.texture });
    }
    if (material.usesLighting) {
      setShaderFloat(
        this.lightingShader.shader,
        this.lightingShader.vertexColorsLoc,
        material.vertexColors ? 1 : 0,
      );
    } else {
      setShaderFloat(
        this.unlitShader.shader,
        this.unlitShader.vertexColorsLoc,
        material.vertexColors ? 1 : 0,
      );
    }
    if (restoreDepthTest) {
      setUiDepthTestEnabled(false);
    }
    if (restoreDepthMask) {
      setUiDepthMaskEnabled(false);
    }
    if (restoreColorMask) {
      setUiColorMaskEnabled(false);
    }
    try {
      if (material.wireframe) {
        if (material.usesLighting) {
          setShaderVec4(
            this.lightingShader.shader,
            this.lightingShader.baseColorLoc,
            material.baseColor,
          );
        }
        if (
          material.transparent &&
          material.blendMode !== raylibBindings.BlendMode.BLEND_ALPHA
        ) {
          raylib.H.EndBlendMode();
          raylib.H.BeginBlendMode(material.blendMode);
        }
        setWireModeEnabled(true);
        try {
          rlFast.DrawMesh(
            nativeMesh.mesh,
            material.material,
            this.matrixForDraw(worldMatrix),
          );
        } finally {
          setWireModeEnabled(false);
        }
        if (
          material.transparent &&
          material.blendMode !== raylibBindings.BlendMode.BLEND_ALPHA
        ) {
          raylib.H.EndBlendMode();
          beginUiAlphaBlend();
        }
        return;
      }

      if (material.usesLighting) {
        setShaderVec4(
          this.lightingShader.shader,
          this.lightingShader.baseColorLoc,
          material.baseColor,
        );
      }

      if (
        material.transparent &&
        material.blendMode !== raylibBindings.BlendMode.BLEND_ALPHA
      ) {
        raylib.H.EndBlendMode();
        raylib.H.BeginBlendMode(material.blendMode);
      }
      rlFast.DrawMesh(
        nativeMesh.mesh,
        material.material,
        this.matrixForDraw(worldMatrix),
      );
      if (
        material.transparent &&
        material.blendMode !== raylibBindings.BlendMode.BLEND_ALPHA
      ) {
        raylib.H.EndBlendMode();
        beginUiAlphaBlend();
      }
    } finally {
      if (restoreDepthTest) {
        setUiDepthTestEnabled(true);
      }
      if (restoreDepthMask) {
        setUiDepthMaskEnabled(true);
      }
      if (restoreColorMask) {
        setUiColorMaskEnabled(true);
      }
    }
  }

  private drawInstance(
    nativeMesh: NativeMesh,
    nativeMaterial: NativeMaterial,
    instance: RenderInstance | InstancedRenderInstance,
  ): void {
    if (isInstancedInstance(instance)) {
      this.worldMatrix.fromArray(instance.worldMatrix as unknown as number[]);
      for (let index = 0; index < instance.instanceCount; index++) {
        this.instanceMatrix.fromArray(
          instance.instanceMatrices as unknown as number[],
          index * 16,
        );
        this.instanceMatrix.premultiply(this.worldMatrix);
        this.drawNativeMesh(
          nativeMesh,
          nativeMaterial,
          this.instanceMatrix.elements,
        );
      }
      return;
    }

    this.drawNativeMesh(nativeMesh, nativeMaterial, instance.worldMatrix);
  }

  /**
   * Puts the UI into the depth buffer, without color, so HUD meshes that keep their depth test
   * (the lasers) go behind UI that is in front of them and stay over UI that is behind them. The UI
   * pass itself writes no depth (it layers by draw order), so one quad per root, its background,
   * stands in for the whole root. The panel shader discards transparent pixels, so rounded corners
   * and see-through containers leave no depth behind.
   */
  private writeUiDepth(): void {
    if (this.uiDepthPanels.length === 0) return;
    setUiColorMaskEnabled(false);
    setUiDepthTestEnabled(true);
    setUiDepthMaskEnabled(true);
    setUiBackfaceCullingEnabled(false);
    try {
      for (const panel of this.uiDepthPanels) this.drawUiPanel(panel, this.uiMvpPV);
    } finally {
      setUiBackfaceCullingEnabled(true);
      setUiColorMaskEnabled(true);
    }
  }

  /**
   * World meshes marked `userData.raythreeHudOverUi` (e.g. controller aim beam) draw
   * after the uikit pass so they are not covered by panel/text quads in the Raylib path.
   */
  private drawHudOverUiInstances(frame: RenderFrame): void {
    const opaque: Array<RenderInstance | InstancedRenderInstance> = [];
    const transparent: Array<RenderInstance | InstancedRenderInstance> = [];
    for (const instance of frame.instances) {
      if (!instance.hudOverUi) {
        continue;
      }
      const props = (instance as { renderProps?: PetplayRenderProps }).renderProps;
      if (this.desktopCursors.length > 0 && props?.cursorOnDesktop) continue;
      const m = this.materials.get(instance.materialId);
      if (m == null) {
        continue;
      }
      (m.transparent ? transparent : opaque).push(instance);
    }
    if (opaque.length === 0 && transparent.length === 0) {
      return;
    }
    transparent.sort((a, b) => this.getInstanceViewDepth(b) - this.getInstanceViewDepth(a));
    setUiDepthMaskEnabled(false);
    setUiDepthTestEnabled(true);
    setUiBackfaceCullingEnabled(false);
    try {
      for (const list of [opaque, transparent]) {
        for (const instance of list) {
          const nativeMesh = this.geometries.get(instance.geometryId);
          const nativeMaterial = this.materials.get(instance.materialId);
          if (nativeMesh == null || nativeMaterial == null) {
            debugLog(
              `hud-over-ui skip node=${instance.nodeId} geometry=${instance.geometryId} material=${instance.materialId} ` +
                `mesh=${nativeMesh != null} materialAsset=${nativeMaterial != null}`,
            );
            continue;
          }
          if (WEBXR_RAYTHREE_DEBUG) {
            debugLog(
              `hud-over-ui draw node=${instance.nodeId} geometry=${instance.geometryId} verts=${nativeMesh.mesh.vertexCount} ` +
                `tris=${nativeMesh.mesh.triangleCount} indices=${
                  (nativeMesh.mesh.indices as unknown as bigint) === ZERO_POINTER ? "no" : "yes"
                }`,
            );
          }
          this.drawInstance(nativeMesh, nativeMaterial, instance);
        }
      }
    } finally {
      setUiBackfaceCullingEnabled(true);
      setUiDepthMaskEnabled(true);
    }
  }

  private getInstanceViewDepth(
    instance: RenderInstance | InstancedRenderInstance,
  ): number {
    return this.getWorldMatrixViewDepth(instance.worldMatrix);
  }

  /**
   * Returns `items` sorted by `compare`, then back to front, computing each item's view depth once
   * into `depths` (by the item's index in `items`). Computing it inside the comparator boxed a
   * number per comparison, twice per frame: a large share of the worker's garbage.
   */
  private sortUiByDepth<T extends { worldMatrix: ArrayLike<number> }>(
    items: readonly T[],
    depths: Float64Array,
    compare: ((left: T, right: T) => number) | null,
  ): T[] {
    const order = this.uiSortOrder;
    order.length = items.length;
    for (let i = 0; i < items.length; i++) {
      order[i] = i;
      depths[i] = this.getWorldMatrixViewDepth(items[i]!.worldMatrix);
    }
    order.sort((left, right) =>
      (compare === null ? 0 : compare(items[left]!, items[right]!)) ||
      depths[right]! - depths[left]!
    );
    const sorted = new Array<T>(items.length);
    for (let i = 0; i < items.length; i++) sorted[i] = items[order[i]!]!;
    return sorted;
  }

  private getWorldMatrixViewDepth(
    worldMatrix: ArrayLike<number>,
  ): number {
    this.sortVector.set(
      Number(worldMatrix[12] ?? 0),
      Number(worldMatrix[13] ?? 0),
      Number(worldMatrix[14] ?? 0),
    );
    this.sortVector.applyMatrix4(this.sortMatrix);
    return -this.sortVector.z;
  }

  /** Fills and returns shared matrix bytes: safe for one immediate FFI/DrawMesh use per call. */
  private matrixForDraw(
    elements: ArrayLike<number>,
  ): raylibBindings.StructBytes<raylibBindings.Matrix> {
    // raylib's Matrix fields are m0 m4 m8 m12 m1 m5 ... : column-major elements, row by row.
    const f = this.raylibMatrixFloats;
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) f[row * 4 + col] = Number(elements[col * 4 + row]);
    }
    return this.raylibMatrixBytes;
  }

  /** Call once per stereo frame, before the first eye. */
  beginUiFrame(): void {
    this.uiFrame++;
    if (this.drawDesktopSurfaces) {
      this.desktopUploader ??= new DesktopTextureUploader();
      this.desktopUploader.update();
    }
  }

  private ensureUikitPanelDataTexture(slot: UiPanelFrameData, rowCount: number): void {
    const h = Math.max(rowCount, 1);
    if (slot.bytes !== null && h <= slot.texH && slot.texture !== null) {
      return;
    }
    if (slot.texture !== null) {
      raylib.H.UnloadTexture(slot.texture);
      slot.texture = null;
    }
    slot.texH = h;
    const w = this.uiPanelDataTexW;
    const fmt = raylib.PixelFormat.PIXELFORMAT_UNCOMPRESSED_R32G32B32A32;
    const byteLen = Number(raylib.H.GetPixelDataSize(w, h, fmt));
    const bytes = new Uint8Array(byteLen);
    slot.bytes = bytes;
    // `UnloadImage` frees `im.data` with raylib's allocator. JS heap pointers
    // (UnsafePointer.of(bytes)) must not be passed through — copy into MemAlloc.
    const heap = raylib.H.MemAlloc(byteLen);
    const heapAddr = voidPointerToBigint(heap);
    if (heapAddr === ZERO_POINTER) {
      slot.bytes = null;
      slot.texH = 0;
      return;
    }
    const heapPtr = pointerFromAddress(heapAddr);
    if (heapPtr === null) {
      slot.bytes = null;
      slot.texH = 0;
      return;
    }
    new Uint8Array(
      new Deno.UnsafePointerView(heapPtr).getArrayBuffer(byteLen),
    ).set(bytes);
    const image: raylib.Image = {
      data: heapAddr as unknown as raylib.Image["data"],
      width: w,
      height: h,
      mipmaps: 1,
      format: fmt,
    };
    const imageHandle = raylibBindings.Image.createPointer(image);
    const im = imageHandle.read();
    slot.texture = raylib.H.LoadTextureFromImage(im);
    raylib.H.UnloadImage(im);
    raylib.H.SetTextureFilter(
      slot.texture,
      raylibBindings.TextureFilter.TEXTURE_FILTER_POINT,
    );
    raylib.H.SetTextureWrap(
      slot.texture,
      raylibBindings.TextureWrap.TEXTURE_WRAP_CLAMP,
    );
  }

  /**
   * Upload this frame's batched panel runs: every run's style rows into one frame texture with a
   * single upload, and each run's quads into its slot. The second eye of a frame reuses both
   * when its runs hold the same panels.
   */
  private prepareUiPanelRuns(ops: UiDrawOp[]): void {
    const parity = this.uiFrame & 1;
    const data = this.uiPanelFrameData[parity] ??= {
      bytes: null,
      texture: null,
      texH: 0,
      frame: -1,
      panels: [],
    };
    const all: WebXRRaythreeUiPanelSnapshot[] = [];
    const runs: Extract<UiDrawOp, { kind: "panels" }>[] = [];
    for (const op of ops) {
      if (op.kind !== "panels") continue;
      for (const p of op.panels) {
        if (!this.isUikitPanelCulled(p)) op.drawn.push(p);
      }
      if (
        WEBXR_RAYTHREE_UI_PANEL_FORCE_UNBATCHED || op.drawn.length === 0 ||
        op.drawn.length > 255 || all.length + op.drawn.length > UI_PANEL_FRAME_ROWS
      ) continue;
      op.rowOffset = all.length;
      for (const p of op.drawn) all.push(p);
      runs.push(op);
    }
    if (all.length === 0) return;
    const reuse = data.frame === this.uiFrame && data.texture !== null &&
      data.panels.length === all.length && data.panels.every((p, i) => p === all[i]);
    if (!reuse) {
      this.ensureUikitPanelDataTexture(data, all.length);
      const up = data.bytes && Deno.UnsafePointer.of(data.bytes as unknown as BufferSource);
      if (!data.bytes || !data.texture || !up) return;
      const f = new Float32Array(data.bytes.buffer, data.bytes.byteOffset, data.bytes.length / 4);
      for (let i = 0; i < all.length; i++) {
        packUikitPanelRow(f, i, all[i]!);
      }
      raylib.H.UpdateTexture(data.texture, up);
      data.frame = this.uiFrame;
      data.panels = all;
      if (WEBXR_RAYTHREE_UI_PANEL_BATCH_DEBUG && !this.loggedUiPanelBatchDebugOnce) {
        this.loggedUiPanelBatchDebugOnce = true;
        LogChannel.log(
          "webxrv2",
          `[webxr] UI panel batch (one-shot): rows=${all.length} runs=${runs.length} ` +
            `tex=${this.uiPanelDataTexW}x${data.texH} mvpLoc=${this.uiPanelBatchShader.mvpLoc} ` +
            `rowOffsetLoc=${this.uiPanelBatchShader.rowOffsetLoc} ` +
            `row0=[${Array.from(f.subarray(0, 16)).map((x) => x.toFixed(4)).join(", ")}]`,
        );
      }
    }
    for (let r = 0; r < runs.length; r++) {
      const op = runs[r]!;
      const slot = this.uiPanelRunSlots[r * 2 + parity] ??= { mesh: null, frame: -1, panels: [] };
      const same = slot.frame === this.uiFrame && slot.mesh !== null &&
        slot.panels.length === op.drawn.length && slot.panels.every((p, i) => p === op.drawn[i]);
      if (!same) this.uploadUiPanelRunQuads(slot, op.drawn);
      op.slot = slot;
    }
  }

  /** Bake one run's world-space quads into its slot's mesh. */
  private uploadUiPanelRunQuads(
    slot: UiPanelRunSlot,
    drawn: WebXRRaythreeUiPanelSnapshot[],
  ): void {
    const vCount = 6 * drawn.length;
    this.ensureUiPanelBatchPool(vCount);
    const pos = this.uiPanelBatchPoolPos;
    const nrm = this.uiPanelBatchPoolN;
    const uv = this.uiPanelBatchPoolUv;
    const col = this.uiPanelBatchPoolC;
    for (let pi = 0; pi < drawn.length; pi++) {
      const panel = drawn[pi]!;
      this.worldMatrix.fromArray(panel.worldMatrix as unknown as number[]);
      for (let v = 0; v < 6; v++) {
        const o3 = (pi * 6 + v) * 3;
        this.clipV4.set(
          UI_QUAD6_POS[v * 3]!,
          UI_QUAD6_POS[v * 3 + 1]!,
          UI_QUAD6_POS[v * 3 + 2]!,
          1,
        );
        this.clipV4.applyMatrix4(this.worldMatrix);
        pos[o3] = this.clipV4.x;
        pos[o3 + 1] = this.clipV4.y;
        pos[o3 + 2] = this.clipV4.z;
        nrm[o3] = 0;
        nrm[o3 + 1] = 0;
        nrm[o3 + 2] = 1;
        const o2 = (pi * 6 + v) * 2;
        uv[o2] = UI_QUAD6_UV[v * 2]!;
        uv[o2 + 1] = UI_QUAD6_UV[v * 2 + 1]!;
        const o4 = (pi * 6 + v) * 4;
        // Panel row index comes from `gl_VertexID/6` in the batch panel shader, not from color.
        col[o4] = 255;
        col[o4 + 1] = 255;
        col[o4 + 2] = 255;
        col[o4 + 3] = 255;
      }
    }
    slot.mesh = this.updateOrCreateDynamicMesh(slot.mesh, vCount, pos, uv, nrm, col);
    slot.frame = this.uiFrame;
    slot.panels = drawn;
  }

  /** Draw a planned panel run: one `DrawMesh` when batched, per-panel draws otherwise. */
  private drawUiPanelOp(
    op: Extract<UiDrawOp, { kind: "panels" }>,
    projView: THREE.Matrix4,
  ): number {
    const data = this.uiPanelFrameData[this.uiFrame & 1];
    if (op.slot === null || op.slot.mesh === null || !data?.texture) {
      let drawn = 0;
      for (const panel of op.panels) {
        if (this.drawUiPanel(panel, projView)) drawn++;
      }
      return drawn;
    }
    setShaderInt(
      this.uiPanelBatchShader.shader,
      this.uiPanelBatchShader.rowOffsetLoc,
      op.rowOffset,
    );
    if (this.uiPanelBatchShader.mvpLoc >= 0) {
      rlFast.SetShaderValueMatrix(
        this.uiPanelBatchShader.shader,
        this.uiPanelBatchShader.mvpLoc,
        this.matrixForDraw(projView.elements as unknown as number[]),
      );
    }
    // Bind panel data like the MSDF text batch: put it on MATERIAL_MAP_ALBEDO so
    // DrawMesh() runs rlEnableTexture (glBindTexture) for the sampler. setShaderValueTexture
    // for a custom uPanelData only sets the uniform; rlgl never binds the id before rlDrawVertexArray.
    const panelDataAlbedo = readMaterialMap(
      this.uiPanelBatchMaterialBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
    );
    writeMaterialMap(
      this.uiPanelBatchMaterialBytes,
      raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
      { ...panelDataAlbedo, texture: data.texture, color: raylib.WHITE },
    );
    rlFast.DrawMesh(
      op.slot.mesh.mesh,
      this.uiPanelBatchMaterial,
      this.matrixForDraw(this.identityMatrix16),
    );
    return op.drawn.length;
  }

  private ensureUiPanelBatchPool(vertexCount: number): void {
    if (this.uiPanelBatchPoolPos.length >= vertexCount * 3) {
      return;
    }
    const cap = Math.max(Math.ceil(vertexCount * 1.2), 1024);
    this.uiPanelBatchPoolPos = new Float32Array(cap * 3);
    this.uiPanelBatchPoolN = new Float32Array(cap * 3);
    this.uiPanelBatchPoolUv = new Float32Array(cap * 2);
    this.uiPanelBatchPoolC = new Uint8Array(cap * 4);
  }

  private ensureTextBatchPool(vertexCount: number): void {
    if (this.textBatchPoolCap >= vertexCount) {
      return;
    }
    this.textBatchPoolCap = Math.max(Math.ceil(vertexCount * 1.2), 1024);
    this.textBatchPoolPos = new Float32Array(this.textBatchPoolCap * 3);
    this.textBatchPoolN = new Float32Array(this.textBatchPoolCap * 3);
    this.textBatchPoolUv = new Float32Array(this.textBatchPoolCap * 2);
    this.textBatchPoolC = new Uint8Array(this.textBatchPoolCap * 4);
  }

  /**
   * One `DrawMesh` for all MSDF labels. Returns drawn *string* count, `null` to use per-text `DrawMesh`.
   */
  private tryDrawUiTextBatched(
    texts: WebXRRaythreeUiSnapshot["texts"],
    projView: THREE.Matrix4,
    fontId: string = DEFAULT_MSDF_FONT,
  ): number | null {
    const atlas = this.ensureMsdfAtlas(fontId);
    if (atlas === null) {
      return null;
    }
    if (atlas.id !== this.lastBatchedTextAtlasId) {
      const albedoMap = readMaterialMap(
        this.uiTextBatchMaterialBytes,
        raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
      );
      writeMaterialMap(
        this.uiTextBatchMaterialBytes,
        raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
        {
          ...albedoMap,
          texture: atlas,
          color: raylib.WHITE,
        },
      );
      this.lastBatchedTextAtlasId = atlas.id;
    }
    let totalV = 0;
    let drawnCount = 0;
    for (const t of texts) {
      if (t.text.length === 0 || t.color[3] <= 0 || t.geometry == null) {
        continue;
      }
      const g = this.getBatchedUiTextGeometry(t);
      if (g == null) {
        continue;
      }
      totalV += g.vertexCount;
      drawnCount++;
    }
    if (drawnCount === 0) {
      return 0;
    }
    if (totalV > 500000) {
      return null;
    }
    const batchKey = `${texts[0]?.rootIndex ?? -1}:${fontId}`;
    const cached = this.uiTextBatchMeshes.get(batchKey);
    const sameSnapshot = cached !== undefined &&
      cached.mesh.vertexCount === totalV &&
      textBatchContentMatches(texts, cached.content) &&
      textBatchTransformsMatch(texts, cached.worldMatrices);
    if (cached !== undefined && sameSnapshot) {
      this.work.textBatchHits++;
      if (this.uiTextBatchShader.mvpLoc >= 0) {
        rlFast.SetShaderValueMatrix(
          this.uiTextBatchShader.shader,
          this.uiTextBatchShader.mvpLoc,
          this.matrixForDraw(projView.elements as unknown as number[]),
        );
      }
      rlFast.DrawMesh(
        cached.mesh.mesh,
        this.uiTextBatchMaterial,
        this.matrixForDraw(this.identityMatrix16),
      );
      return drawnCount;
    }
    this.work.textBatchRebuilds++;
    this.work.textVerticesUploaded += totalV;
    this.ensureTextBatchPool(totalV);
    let wx = 0;
    for (const t of texts) {
      if (t.text.length === 0 || t.color[3] <= 0 || t.geometry == null) {
        continue;
      }
      const g = this.getBatchedUiTextGeometry(t);
      if (g == null) {
        continue;
      }
      this.uiMvpW.fromArray(t.worldMatrix as unknown as number[]);
      for (let i = 0; i < g.vertexCount; i++) {
        this.clipV4.set(
          g.positions3D[i * 3]!,
          g.positions3D[i * 3 + 1]!,
          g.positions3D[i * 3 + 2]!,
          1,
        );
        this.clipV4.applyMatrix4(this.uiMvpW);
        const o3 = wx * 3;
        this.textBatchPoolPos[o3] = this.clipV4.x;
        this.textBatchPoolPos[o3 + 1] = this.clipV4.y;
        this.textBatchPoolPos[o3 + 2] = this.clipV4.z;
        this.textBatchPoolN[o3] = 0;
        this.textBatchPoolN[o3 + 1] = 0;
        this.textBatchPoolN[o3 + 2] = 0;
        const o2 = wx * 2;
        this.textBatchPoolUv[o2] = g.uvs[i * 2]!;
        this.textBatchPoolUv[o2 + 1] = g.uvs[i * 2 + 1]!;
        const o4 = wx * 4;
        this.textBatchPoolC[o4] = Math.round(t.color[0] * 255);
        this.textBatchPoolC[o4 + 1] = Math.round(t.color[1] * 255);
        this.textBatchPoolC[o4 + 2] = Math.round(t.color[2] * 255);
        this.textBatchPoolC[o4 + 3] = Math.round(t.color[3] * 255);
        wx++;
      }
    }
    const mesh = this.updateOrCreateDynamicMesh(
      cached?.mesh ?? null,
      totalV,
      this.textBatchPoolPos,
      this.textBatchPoolUv,
      this.textBatchPoolN,
      this.textBatchPoolC,
    );
    this.uiTextBatchMeshes.set(batchKey, {
      mesh,
      content: captureTextBatchContent(texts),
      worldMatrices: captureTextBatchTransforms(texts),
    });
    if (this.uiTextBatchShader.mvpLoc >= 0) {
      rlFast.SetShaderValueMatrix(
        this.uiTextBatchShader.shader,
        this.uiTextBatchShader.mvpLoc,
        this.matrixForDraw(projView.elements as unknown as number[]),
      );
    }
    rlFast.DrawMesh(
      mesh.mesh,
      this.uiTextBatchMaterial,
      this.matrixForDraw(this.identityMatrix16),
    );
    return drawnCount;
  }

  private getBatchedUiTextGeometry(
    text: WebXRRaythreeUiSnapshot["texts"][number],
  ): MsdfCpuGeometry | null {
    const source = text.geometry;
    if (source == null) {
      return null;
    }
    const cached = this.uiTextCpuGeometries.get(source);
    if (cached?.version === source.version) {
      return cached.geometry;
    }
    this.work.textGeometryBuilds++;
    let geometry = buildMsdfGeometryCpu(
      source.positions,
      source.uvs,
      source.indices,
      text.text,
    );
    if (geometry == null) {
      return null;
    }
    if (!geometry.expanded) {
      const expanded = expandIndexedMsdfTriangles(
        geometry.positions3D,
        geometry.uvs,
        geometry.indices!,
      );
      geometry = {
        ...geometry,
        ...expanded,
        expanded: true,
        indices: null,
        triangleCount: expanded.vertexCount / 3,
      };
    }
    this.uiTextCpuGeometries.set(source, {
      geometry,
      version: source.version,
    });
    return geometry;
  }

  private updateOrCreateDynamicMesh(
    existing: DynamicNativeMesh | null,
    vertexCount: number,
    positions: Float32Array,
    uvs: Float32Array,
    normals: Float32Array,
    colors: Uint8Array,
  ): DynamicNativeMesh {
    if (existing !== null && existing.vertexCount === vertexCount) {
      raylib.H.UpdateMeshBuffer(
        existing.mesh,
        0,
        bufferPointer(positions.subarray(0, vertexCount * 3)),
        vertexCount * 3 * Float32Array.BYTES_PER_ELEMENT,
        0,
      );
      raylib.H.UpdateMeshBuffer(
        existing.mesh,
        1,
        bufferPointer(uvs.subarray(0, vertexCount * 2)),
        vertexCount * 2 * Float32Array.BYTES_PER_ELEMENT,
        0,
      );
      raylib.H.UpdateMeshBuffer(
        existing.mesh,
        2,
        bufferPointer(normals.subarray(0, vertexCount * 3)),
        vertexCount * 3 * Float32Array.BYTES_PER_ELEMENT,
        0,
      );
      raylib.H.UpdateMeshBuffer(
        existing.mesh,
        3,
        bufferPointer(colors.subarray(0, vertexCount * 4)),
        vertexCount * 4 * Uint8Array.BYTES_PER_ELEMENT,
        0,
      );
      return existing;
    }

    if (existing !== null) {
      this.unloadNativeMesh(existing);
    }
    const meshHandle = raylibBindings.Mesh.createPointer({
      vertexCount,
      triangleCount: vertexCount / 3,
      vertices: pointerAddress(positions.subarray(0, vertexCount * 3)),
      texcoords: pointerAddress(uvs.subarray(0, vertexCount * 2)),
      texcoords2: ZERO_POINTER,
      normals: pointerAddress(normals.subarray(0, vertexCount * 3)),
      tangents: ZERO_POINTER,
      colors: pointerAddress(colors.subarray(0, vertexCount * 4)),
      indices: ZERO_POINTER,
      animVertices: ZERO_POINTER,
      animNormals: ZERO_POINTER,
      boneIds: ZERO_POINTER,
      boneWeights: ZERO_POINTER,
      boneMatrices: ZERO_POINTER,
      boneCount: 0,
      vaoId: 0,
      vboId: ZERO_POINTER,
    } as unknown as raylibBindings.Mesh);
    raylib.H.UploadMesh(meshHandle.pointer, false);
    const uploaded = meshHandle.read();
    const sanitized = sanitizeUploadedMesh(uploaded);
    meshHandle.write(sanitized);
    return { mesh: sanitized, vertexCount };
  }

  private unloadNativeMesh(nativeMesh: NativeMesh): void {
    if (nativeMesh.model !== undefined) {
      raylib.H.UnloadModel(nativeMesh.model);
      return;
    }
    unloadUploadedMeshGpuOnly(nativeMesh.mesh);
  }
}

function createNativeMaterial(
  asset: MaterialAsset,
  baseMaterial: raylibBindings.Material,
  lightingShader: LightingShader,
  unlitShader: UnlitShader,
): NativeMaterial {
  // MaterialAsset.baseColor from raythree extract is sRGB 0-1 per channel (see colorToTriplet in extract).
  // Raylib map color uses 0-255; multiply here before toRaylibColor.
  const mapsBytes = cloneMaterialMaps(baseMaterial);
  const albedoMap = readMaterialMap(
    mapsBytes,
    raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
  );
  writeMaterialMap(
    mapsBytes,
    raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO,
    {
      ...albedoMap,
      color: toRaylibColor([
        asset.baseColor[0] * 255,
        asset.baseColor[1] * 255,
        asset.baseColor[2] * 255,
        asset.baseColor[3] * 255,
      ]),
    },
  );

  const usesLighting = asset.kind === "standard";
  const material = {
    shader: usesLighting ? lightingShader.shader : unlitShader.shader,
    maps: pointerAddress(mapsBytes),
    params: [...baseMaterial.params] as [number, number, number, number],
  } as unknown as raylibBindings.Material;

  return {
    material,
    mapsBytes,
    baseColor: asset.baseColor,
    usesLighting,
    transparent: asset.state.transparent || asset.opacity < 0.999,
    blendMode: toRaylibBlendMode(asset.state.blendMode),
    wireframe: asset.state.wireframe === true,
    depthTest: asset.state.depthTest !== false,
    depthWrite: asset.state.depthWrite !== false,
    colorWrite: asset.state.colorWrite !== false,
    vertexColors: asset.vertexColors === true,
  };
}

function toRaylibBlendMode(
  blendMode: MaterialAsset["state"]["blendMode"],
): raylibBindings.BlendMode {
  switch (blendMode) {
    case "add":
      return raylibBindings.BlendMode.BLEND_ADDITIVE;
    case "multiply":
      return raylibBindings.BlendMode.BLEND_MULTIPLIED;
    case "alpha":
    case "opaque":
    default:
      return raylibBindings.BlendMode.BLEND_ALPHA;
  }
}

function createLightingShader(): LightingShader {
  const shader = raylib.H.LoadShaderFromMemory(
    LIGHTING_VERTEX_SHADER,
    LIGHTING_FRAGMENT_SHADER,
  );
  const samplerLocs = new Int32Array(new Deno.UnsafePointerView(
    Deno.UnsafePointer.create(BigInt(shader.locs as unknown as bigint))!,
  ).getArrayBuffer(32 * 4));
  samplerLocs[raylibBindings.ShaderLocationIndex.SHADER_LOC_MAP_ALBEDO + 3] = raylib.H
    .GetShaderLocation(shader, "texture3");

  return {
    shader,
    lightPositionLoc: raylib.H.GetShaderLocation(shader, "uLightPosition"),
    lightColorLoc: raylib.H.GetShaderLocation(shader, "uLightColor"),
    ambientColorLoc: raylib.H.GetShaderLocation(shader, "uAmbientColor"),
    viewPositionLoc: raylib.H.GetShaderLocation(shader, "uViewPosition"),
    lightIntensityLoc: raylib.H.GetShaderLocation(shader, "uLightIntensity"),
    lightRangeLoc: raylib.H.GetShaderLocation(shader, "uLightRange"),
    baseColorLoc: raylib.H.GetShaderLocation(shader, "uBaseColor"),
    vertexColorsLoc: raylib.H.GetShaderLocation(shader, "uVertexColors"),
    envEnabledLoc: raylib.H.GetShaderLocation(shader, "uEnvEnabled"),
    shLocs: ["uSHAr", "uSHAg", "uSHAb", "uSHBr", "uSHBg", "uSHBb"].map((name) =>
      raylib.H.GetShaderLocation(shader, name)
    ),
    shCLoc: raylib.H.GetShaderLocation(shader, "uSHC"),
    envAxisLocs: ["uEnvX", "uEnvY", "uEnvZ"].map((name) =>
      raylib.H.GetShaderLocation(shader, name)
    ),
    mainDirLoc: raylib.H.GetShaderLocation(shader, "uMainDir"),
    mainColorLoc: raylib.H.GetShaderLocation(shader, "uMainColor"),
    envOriginLoc: raylib.H.GetShaderLocation(shader, "uEnvOrigin"),
    envScaleLoc: raylib.H.GetShaderLocation(shader, "uEnvScale"),
    vertexLightLocs: ["uVLX", "uVLY", "uVLZ", "uVLAtten"].map((name) =>
      raylib.H.GetShaderLocation(shader, name)
    ),
    vertexLightColorLocs: [0, 1, 2, 3].map((i) =>
      raylib.H.GetShaderLocation(shader, `uVLColor${i}`)
    ),
  };
}

function createUnlitShader(): UnlitShader {
  const shader = raylib.H.LoadShaderFromMemory(UNLIT_VERTEX_SHADER, UNLIT_FRAGMENT_SHADER);
  return { shader, vertexColorsLoc: raylib.H.GetShaderLocation(shader, "uVertexColors") };
}

function createUiPanelShader(): UiPanelShader {
  const shader = raylib.H.LoadShaderFromMemory(
    UI_PANEL_VERTEX_SHADER,
    UI_PANEL_FRAGMENT_SHADER,
  );
  return {
    shader,
    mvpLoc: raylib.H.GetShaderLocation(shader, "mvp"),
    worldLoc: raylib.H.GetShaderLocation(shader, "uWorld"),
    clippingLoc: raylib.H.GetShaderLocation(shader, "uClipping"),
    backgroundColorLoc: raylib.H.GetShaderLocation(shader, "uBackgroundColor"),
    borderColorLoc: raylib.H.GetShaderLocation(shader, "uBorderColor"),
    borderSizeLoc: raylib.H.GetShaderLocation(shader, "uBorderSize"),
    borderRadiusLoc: raylib.H.GetShaderLocation(shader, "uBorderRadius"),
    dimensionsLoc: raylib.H.GetShaderLocation(shader, "uDimensions"),
    hasTextureLoc: raylib.H.GetShaderLocation(shader, "uHasTexture"),
    uvTransformLoc: raylib.H.GetShaderLocation(shader, "uUvTransform"),
    depthOffsetLoc: raylib.H.GetShaderLocation(shader, "uDepthOffset"),
  };
}

function createUiTextShader(): UiTextShader {
  const shader = raylib.H.LoadShaderFromMemory(
    UI_TEXT_VERTEX_SHADER,
    UI_TEXT_FRAGMENT_SHADER,
  );
  return {
    shader,
    mvpLoc: raylib.H.GetShaderLocation(shader, "mvp"),
    tintLoc: raylib.H.GetShaderLocation(shader, "uTint"),
    pxRangeLoc: raylib.H.GetShaderLocation(shader, "uPxRange"),
    atlasSizeLoc: raylib.H.GetShaderLocation(shader, "uAtlasSize"),
  };
}

function createUiTextBatchShader(): UiTextBatchShader {
  const shader = raylib.H.LoadShaderFromMemory(
    UI_TEXT_BATCH_VERTEX_SHADER,
    UI_TEXT_BATCH_FRAGMENT_SHADER,
  );
  return {
    shader,
    mvpLoc: raylib.H.GetShaderLocation(shader, "mvp"),
  };
}

function createUiPanelBatchShader(): UiPanelBatchShader {
  const shader = raylib.H.LoadShaderFromMemory(
    UI_PANEL_BATCH_VERTEX_SHADER,
    UI_PANEL_BATCH_FRAGMENT_SHADER,
  );
  return {
    shader,
    mvpLoc: raylib.H.GetShaderLocation(shader, "mvp"),
    rowOffsetLoc: raylib.H.GetShaderLocation(shader, "uRowOffset"),
    texture0Loc: raylib.H.GetShaderLocation(shader, "texture0"),
  };
}

function applyLighting(shader: LightingShader, frame: RenderFrame): void {
  let ar = 0.1;
  let ag = 0.1;
  let ab = 0.12;
  let point: (typeof frame.lights)[number] | undefined;
  for (const light of frame.lights) {
    if (light.type === "ambient") {
      ar += light.color[0] * light.intensity;
      ag += light.color[1] * light.intensity;
      ab += light.color[2] * light.intensity;
    } else if (
      point === undefined && light.type === "point" &&
      light.position !== undefined
    ) {
      point = light;
    }
  }
  const ambientColor: [number, number, number] = [ar, ag, ab];

  const lightPosition = point?.position ?? [0, 6, 0];
  const lightColor = point?.color ?? [1, 1, 1];
  const lightIntensity = point?.intensity ?? 0;
  const lightRange = point?.distance ?? 0;

  setShaderVec3(shader.shader, shader.lightPositionLoc, lightPosition);
  setShaderVec3(shader.shader, shader.lightColorLoc, lightColor);
  setShaderVec3(shader.shader, shader.ambientColorLoc, ambientColor);
  setShaderVec3(shader.shader, shader.viewPositionLoc, frame.camera.position);
  setShaderFloat(shader.shader, shader.lightIntensityLoc, lightIntensity);
  setShaderFloat(shader.shader, shader.lightRangeLoc, lightRange);

  // VRChat's lighting replaces the fixed ambient while a depth block keeps it fresh.
  const env = environmentLighting();
  setShaderFloat(shader.shader, shader.envEnabledLoc, env ? 1 : 0);
  if (!env) return;
  const sh = [...env.shA, ...env.shB];
  for (let i = 0; i < 6; i++) {
    setShaderVec4(shader.shader, shader.shLocs[i], sh[i] as [number, number, number, number]);
  }
  setShaderVec3(shader.shader, shader.shCLoc, env.shC as [number, number, number]);
  for (let i = 0; i < 3; i++) {
    setShaderVec3(
      shader.shader,
      shader.envAxisLocs[i],
      env.trackingToUnity.slice(i * 3, i * 3 + 3) as [number, number, number],
    );
  }
  setShaderVec3(
    shader.shader,
    shader.mainDirLoc,
    (env.mainDirection ?? [0, 1, 0]) as [number, number, number],
  );
  setShaderVec3(shader.shader, shader.mainColorLoc, env.mainColor as [number, number, number]);
  setShaderVec3(shader.shader, shader.envOriginLoc, env.trackingOrigin as [number, number, number]);
  setShaderFloat(shader.shader, shader.envScaleLoc, env.trackingScale);
  const vl = env.vertexLights;
  [vl.x, vl.y, vl.z, vl.atten].forEach((v, i) =>
    setShaderVec4(shader.shader, shader.vertexLightLocs[i], v as [number, number, number, number])
  );
  vl.colors.forEach((c, i) =>
    setShaderVec3(shader.shader, shader.vertexLightColorLocs[i], c as [number, number, number])
  );
}

function writeMaterialMap(
  bytes: Uint8Array,
  index: number,
  value: raylibBindings.MaterialMap,
): void {
  const offset = index * raylibBindings.MaterialMap.byteSize;
  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset + offset,
    raylibBindings.MaterialMap.byteSize,
  );
  raylibBindings.MaterialMap.writeBytes(value, view);
}

function readMaterialMap(
  bytes: Uint8Array,
  index: number,
): raylibBindings.MaterialMap {
  const offset = index * raylibBindings.MaterialMap.byteSize;
  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset + offset,
    raylibBindings.MaterialMap.byteSize,
  );
  return raylibBindings.MaterialMap.readBytes(view);
}

function cloneMaterialMaps(
  baseMaterial: raylibBindings.Material,
): Uint8Array {
  const bytes = new Uint8Array(
    raylibBindings.MaterialMap.byteSize * MAX_MATERIAL_MAPS,
  );
  const mapsPointer = pointerFromAddress(baseMaterial.maps);
  if (mapsPointer === null) {
    return bytes;
  }

  new Deno.UnsafePointerView(mapsPointer).copyInto(bytes);
  return bytes;
}

/** VR occlusion input (`WebXRRaythreeRaylibRenderer.setDepthOccluder`). */
export type DepthOccluder = {
  /** The block in VRChat's window texture, as the desktop foreground decodes it. */
  block: import("./vrchatDepth/foreground.ts").DepthForegroundBlock;
  /** VRChat camera space (world units) -> tracking metres, column-major (alignment scale included). */
  cameraToTracking: ArrayLike<number>;
  /** The block's projection terms (`DepthFrameHeader.projection`). */
  projection: { m00: number; m11: number; m02: number; m12: number };
  /** Samples a side of the occluder grid. */
  grid: number;
  /** How far behind VRChat's surfaces the occluder sits, along each ray, in camera units. */
  biasCameraUnits: number;
};

/** The block decode's lookup textures: the 1D calibration LUT (metalness slot) and its bytes. */
function createBlockInputs(baseMaterial: raylibBindings.Material) {
  const maps = cloneMaterialMaps(baseMaterial);
  const lutBytes = new Uint8Array(768);
  // GRAYSCALE is one byte per texel: 256 levels a row, one row per channel.
  const lut = raylib.H.LoadTextureFromImage(
    {
      data: pointerAddress(lutBytes),
      width: 256,
      height: 3,
      mipmaps: 1,
      format: raylib.PixelFormat.PIXELFORMAT_UNCOMPRESSED_GRAYSCALE,
    } as unknown as raylibBindings.Image,
  );
  raylib.H.SetTextureFilter(lut, raylib.TextureFilter.TEXTURE_FILTER_POINT);
  const metal = readMaterialMap(maps, raylibBindings.MaterialMapIndex.MATERIAL_MAP_METALNESS);
  writeMaterialMap(maps, raylibBindings.MaterialMapIndex.MATERIAL_MAP_METALNESS, {
    ...metal,
    texture: lut,
  });
  return { maps, lut, lutBytes };
}

/**
 * Points a block decode's material at `block`: the window texture (albedo, lent by the capture),
 * the 1D LUT bytes and the 3D table (normal slot), uploading only what changed.
 */
function bindBlockInputs(
  gpu: {
    maps: Uint8Array;
    lut: raylibBindings.Texture2D;
    lutBytes: Uint8Array;
    table: raylibBindings.Texture2D | null;
    tableRevision: number;
  },
  block: import("./vrchatDepth/foreground.ts").DepthForegroundBlock,
): void {
  const table = block.table3d;
  if (table && table.revision !== gpu.tableRevision) {
    if (!gpu.table || gpu.table.width !== table.width || gpu.table.height !== table.height) {
      if (gpu.table) raylib.H.UnloadTexture(gpu.table);
      gpu.table = raylib.H.LoadTextureFromImage(
        {
          data: pointerAddress(table.data),
          width: table.width,
          height: table.height,
          mipmaps: 1,
          format: raylib.PixelFormat.PIXELFORMAT_UNCOMPRESSED_R8G8B8A8,
        } as unknown as raylibBindings.Image,
      );
      raylib.H.SetTextureFilter(gpu.table, raylib.TextureFilter.TEXTURE_FILTER_POINT);
      const normal = readMaterialMap(gpu.maps, raylibBindings.MaterialMapIndex.MATERIAL_MAP_NORMAL);
      writeMaterialMap(gpu.maps, raylibBindings.MaterialMapIndex.MATERIAL_MAP_NORMAL, {
        ...normal,
        texture: gpu.table,
      });
    } else raylib.H.UpdateTexture(gpu.table, Deno.UnsafePointer.of(table.data));
    gpu.tableRevision = table.revision;
  }
  if (!sameBytes(gpu.lutBytes, block.luts)) {
    gpu.lutBytes.set(block.luts);
    raylib.H.UpdateTexture(gpu.lut, Deno.UnsafePointer.of(gpu.lutBytes));
  }
  // The window texture belongs to the capture; only its name is lent to the material.
  const albedo = readMaterialMap(gpu.maps, raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO);
  writeMaterialMap(gpu.maps, raylibBindings.MaterialMapIndex.MATERIAL_MAP_ALBEDO, {
    ...albedo,
    texture: {
      id: block.textureId,
      width: block.textureWidth,
      height: block.textureHeight,
      mipmaps: 1,
      format: raylib.PixelFormat.PIXELFORMAT_UNCOMPRESSED_R8G8B8A8,
    } as unknown as raylibBindings.Texture2D,
  });
}

/**
 * `OCCLUDER_VERTEX`'s grid: (grid − 1)² quads of two unshared triangles; each vertex is
 * (quad x, quad y, corner code 0..5).
 */
export function createOccluderGridAsset(grid: number): GeometryAsset {
  const quads = grid - 1;
  const array = new Float32Array(quads * quads * 6 * 3);
  let o = 0;
  for (let j = 0; j < quads; j++) {
    for (let i = 0; i < quads; i++) {
      for (let code = 0; code < 6; code++) {
        array[o++] = i;
        array[o++] = j;
        array[o++] = code;
      }
    }
  }
  return {
    id: -2,
    topology: "triangles",
    revision: 1,
    debugLabel: "vrc-depth-occluder-grid",
    attributes: {
      position: {
        itemSize: 3,
        count: array.length / 3,
        normalized: false,
        componentType: "Float32Array",
        array,
      },
    },
  } as unknown as GeometryAsset;
}

function createUiQuadGeometryAsset(): GeometryAsset {
  return {
    id: -1,
    topology: "triangles",
    revision: 1,
    debugLabel: "raylib-ui-quad",
    attributes: {
      position: {
        itemSize: 3,
        count: 6,
        normalized: false,
        componentType: "Float32Array",
        array: new Float32Array([
          -0.5,
          -0.5,
          0,
          0.5,
          -0.5,
          0,
          0.5,
          0.5,
          0,
          -0.5,
          -0.5,
          0,
          0.5,
          0.5,
          0,
          -0.5,
          0.5,
          0,
        ]),
      },
      uv: {
        itemSize: 2,
        count: 6,
        normalized: false,
        componentType: "Float32Array",
        array: new Float32Array([
          0,
          1,
          1,
          1,
          1,
          0,
          0,
          1,
          1,
          0,
          0,
          0,
        ]),
      },
      normal: {
        itemSize: 3,
        count: 6,
        normalized: false,
        componentType: "Float32Array",
        array: new Float32Array([
          0,
          0,
          1,
          0,
          0,
          1,
          0,
          0,
          1,
          0,
          0,
          1,
          0,
          0,
          1,
          0,
          0,
          1,
        ]),
      },
    },
  };
}

function readUiColor(
  data: Float32Array,
  offset: number,
): [number, number, number, number] {
  return [
    Math.round((data[offset] ?? 0) * 255),
    Math.round((data[offset + 1] ?? 0) * 255),
    Math.round((data[offset + 2] ?? 0) * 255),
    Math.round((data[offset + 3] ?? 0) * 255),
  ];
}

function unpackUiBorderRadius(
  packedRadius: number,
): [number, number, number, number] {
  return [
    Math.floor(packedRadius / 125000) % 50,
    Math.floor(packedRadius / 2500) % 50,
    Math.floor(packedRadius / 50) % 50,
    Math.floor(packedRadius) % 50,
  ].map((value) => value * 0.01) as [number, number, number, number];
}

/**
 * uikit colors originate as `THREE.Color`, so they arrive in Three's **working**
 * space (linear-sRGB while `ColorManagement` is enabled) rather than as the
 * authored sRGB value. Writing them straight to the framebuffer renders every
 * surface far too dark and shifts saturated hues — `#ffc300` reaches the screen
 * as `#ff8b00`.
 *
 * raythree converts on the way out of extraction so its IR is sRGB-encoded
 * (see `MaterialAsset.baseColor`); the uikit snapshot bypasses raythree, so it
 * has to be converted here to keep the two paths on the same contract. Every
 * shader then just writes the color it is handed.
 *
 * No-op when `ColorManagement` is disabled, since the value is already sRGB.
 */
function linearToSrgbChannel(value: number): number {
  if (!THREE.ColorManagement.enabled) return value;
  return value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
}

function toShaderColor(
  color: [number, number, number, number],
): [number, number, number, number] {
  return [
    linearToSrgbChannel(color[0] / 255),
    linearToSrgbChannel(color[1] / 255),
    linearToSrgbChannel(color[2] / 255),
    // Alpha is a coverage weight, not light: it must not be transfer-encoded.
    color[3] / 255,
  ];
}

/**
 * Does this panel occupy the same rectangle as this image?
 *
 * Used to place an image directly after the panel it fills in the draw order.
 * Both are compared in world space: the image's `Content` box is laid out to the
 * same rect as the panel, so their translations coincide and their extents match
 * once the panel's px size is scaled by the shared px-to-world factor.
 */
function panelMatchesImage(
  panel: WebXRRaythreeUiSnapshot["panels"][number],
  image: WebXRRaythreeUiSnapshot["images"][number],
): boolean {
  const panelWidth = Number(panel.data[14] ?? 0);
  const panelHeight = Number(panel.data[15] ?? 0);
  if (panelWidth <= 0 || panelHeight <= 0) {
    return false;
  }
  // Same box in px, within a pixel of rounding.
  if (
    Math.abs(panelWidth - image.width) > 1 ||
    Math.abs(panelHeight - image.height) > 1
  ) {
    return false;
  }
  // ...and in the same place. The tolerance is a fraction of the panel's own
  // world size, so it scales with the UI rather than assuming a unit system.
  const scale = Math.hypot(
    image.worldMatrix[0] ?? 0,
    image.worldMatrix[1] ?? 0,
    image.worldMatrix[2] ?? 0,
  );
  const tolerance = Math.max(scale * 0.05, 1e-4);
  return Math.abs((panel.worldMatrix[12] ?? 0) - (image.worldMatrix[12] ?? 0)) < tolerance &&
    Math.abs((panel.worldMatrix[13] ?? 0) - (image.worldMatrix[13] ?? 0)) < tolerance &&
    Math.abs((panel.worldMatrix[14] ?? 0) - (image.worldMatrix[14] ?? 0)) < tolerance;
}

function compareUiOrderInfo(
  left: WebXRRaythreeUiOrderInfo | undefined,
  right: WebXRRaythreeUiOrderInfo | undefined,
): number {
  if (left == null || right == null) {
    return 0;
  }
  return (left.majorIndex - right.majorIndex) ||
    (left.minorIndex - right.minorIndex) ||
    (left.elementType - right.elementType) ||
    (left.patchIndex - right.patchIndex);
}

/** A root background at least this opaque hides what is behind it from the lasers. */
const UI_DEPTH_MIN_OPACITY = 0.5;

function computeUiDepthOffset(
  orderInfo: WebXRRaythreeUiOrderInfo | undefined,
  instanceIndex: number,
): number {
  const groupOffset = orderInfo == null ? 0 : orderInfo.majorIndex * 0.000001 +
    orderInfo.minorIndex * 0.00000001 +
    orderInfo.elementType * 0.000000001 +
    orderInfo.patchIndex * 0.00000000001;
  return groupOffset + instanceIndex * 0.0000001;
}

const _uikitQuadGeo = createUiQuadGeometryAsset();
const UI_QUAD6_POS = new Float32Array(
  _uikitQuadGeo.attributes.position!.array as ArrayLike<number>,
);
const UI_QUAD6_UV = new Float32Array(
  _uikitQuadGeo.attributes.uv!.array as ArrayLike<number>,
);

/**
 * 9×RGBAf texels (36 floats) per row; row index = instanced id in
 * [UI_PANEL_BATCH_FRAGMENT_SHADER](webxrRaythreeRaylibRenderer.ts).
 */
function packUikitPanelRow(
  destFloats: Float32Array,
  row: number,
  panel: WebXRRaythreeUiPanelSnapshot,
): void {
  const base = row * 36;
  const d = panel.data;
  const c = panel.clipping;
  for (let i = 0; i < 4; i++) {
    destFloats[base + i] = d[i] ?? 0;
  }
  const bg = toShaderColor(readUiColor(d, 4));
  destFloats[base + 4] = bg[0]!;
  destFloats[base + 5] = bg[1]!;
  destFloats[base + 6] = bg[2]!;
  destFloats[base + 7] = bg[3]!;
  const br = toShaderColor(readUiColor(d, 9));
  destFloats[base + 8] = br[0]!;
  destFloats[base + 9] = br[1]!;
  destFloats[base + 10] = br[2]!;
  destFloats[base + 11] = br[3]!;
  const rad = unpackUiBorderRadius(d[8] ?? 0);
  destFloats[base + 12] = rad[0]!;
  destFloats[base + 13] = rad[1]!;
  destFloats[base + 14] = rad[2]!;
  destFloats[base + 15] = rad[3]!;
  const w = Math.max(0, Number(d[14] ?? 0));
  const h = Math.max(0, Number(d[15] ?? 0));
  const dep = computeUiDepthOffset(panel.orderInfo, panel.instanceIndex);
  destFloats[base + 16] = w;
  destFloats[base + 17] = h;
  destFloats[base + 18] = dep;
  destFloats[base + 19] = 0;
  for (let i = 0; i < 16; i++) {
    destFloats[base + 20 + i] = c[i] ?? 0;
  }
}

function setShaderVec2(
  shader: raylibBindings.Shader,
  location: number,
  x: number,
  y: number,
): void {
  const values = new Float32Array([x, y]);
  const pointer = Deno.UnsafePointer.of(values);
  if (pointer === null) {
    return;
  }
  rlFast.SetShaderValue(
    shader,
    location,
    pointer,
    raylibBindings.ShaderUniformDataType.SHADER_UNIFORM_VEC2,
  );
}

function toFloat32ArrayLoose(value: unknown): Float32Array {
  if (value instanceof Float32Array) return value;
  if (Array.isArray(value)) {
    return Float32Array.from(value as ArrayLike<number>);
  }
  if (value != null && typeof value === "object") {
    const maybeLength = (value as { length?: number }).length;
    if (typeof maybeLength === "number") {
      return Float32Array.from(value as ArrayLike<number>);
    }
    // JSON-serialized typed array: {"0": x, "1": y, ...} — sort numeric keys.
    const keys = Object.keys(value as Record<string, number>)
      .filter((key) => /^\d+$/.test(key))
      .sort((a, b) => Number(a) - Number(b));
    const out = new Float32Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
      out[i] = Number((value as Record<string, number>)[keys[i]]);
    }
    return out;
  }
  return new Float32Array(0);
}

function toUint16ArrayLoose(value: unknown): Uint16Array {
  if (value instanceof Uint16Array) return value.slice();
  if (value instanceof Uint32Array) return new Uint16Array(value);
  if (Array.isArray(value)) return Uint16Array.from(value as ArrayLike<number>);
  if (value != null && typeof value === "object") {
    const maybeLength = (value as { length?: number }).length;
    if (typeof maybeLength === "number") {
      return Uint16Array.from(value as ArrayLike<number>);
    }
    const keys = Object.keys(value as Record<string, number>)
      .filter((key) => /^\d+$/.test(key))
      .sort((a, b) => Number(a) - Number(b));
    const out = new Uint16Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
      out[i] = Number((value as Record<string, number>)[keys[i]]);
    }
    return out;
  }
  return new Uint16Array(0);
}

type MsdfCpuGeometry = {
  positions3D: Float32Array;
  uvs: Float32Array;
  normals: Float32Array;
  colors: Uint8Array;
  indices: Uint16Array | null;
  vertexCount: number;
  triangleCount: number;
  expanded: boolean;
};

/**
 * CPU-side MSDF triangulation (same as {@link createNativeMeshFromMsdfBuffers} before GPU upload);
 * used to merge many labels into a single `DrawMesh`.
 */
function buildMsdfGeometryCpu(
  positionsRaw: unknown,
  uvsRaw: unknown,
  indicesRaw: unknown,
  label?: string,
): MsdfCpuGeometry | null {
  const positions2D = toFloat32ArrayLoose(positionsRaw);
  const uvs = toFloat32ArrayLoose(uvsRaw);
  const vertexCount = positions2D.length / 2;
  if (vertexCount <= 0) return null;
  const positions3D = new Float32Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i++) {
    positions3D[i * 3] = positions2D[i * 2]!;
    positions3D[i * 3 + 1] = positions2D[i * 2 + 1]!;
    positions3D[i * 3 + 2] = 0;
  }
  const normals = new Float32Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i++) {
    normals[i * 3 + 2] = 1;
  }
  const indicesAny = toIndexArrayLoose(indicesRaw);
  const topology = analyzeMsdfIndexTopology(indicesAny, vertexCount);
  const useExpandedTriangles = WEBXR_RAYTHREE_TEXT_FORCE_NON_INDEXED ||
    topology.maxIndex > 65535;
  if (WEBXR_RAYTHREE_TEXT_ASSERT) {
    assertMsdfTopologyInvariants(topology, label ?? "<text>");
  }
  if (useExpandedTriangles) {
    debugLog(
      `msdf index expansion text="${label ?? "<text>"}" maxIndex=${topology.maxIndex} ` +
        `indices=${indicesAny.length} vertices=${vertexCount}`,
    );
    const expanded = expandIndexedMsdfTriangles(positions3D, uvs, indicesAny);
    const expandedNormals = new Float32Array(expanded.vertexCount * 3);
    for (let i = 0; i < expanded.vertexCount; i++) {
      expandedNormals[i * 3 + 2] = 1;
    }
    const expandedColors = buildOpaqueWhiteColors(expanded.vertexCount);
    return {
      positions3D: expanded.positions3D,
      uvs: expanded.uvs,
      normals: expandedNormals,
      colors: expandedColors,
      indices: null,
      vertexCount: expanded.vertexCount,
      triangleCount: expanded.vertexCount / 3,
      expanded: true,
    };
  }

  const colors = buildOpaqueWhiteColors(vertexCount);
  const indices = toUint16ArrayLoose(indicesAny);
  if (WEBXR_RAYTHREE_TEXT_ASSERT) {
    assertMsdfConversionInvariants(
      positions2D,
      positions3D,
      uvs,
      indices,
      label ?? "<text>",
    );
  }
  return {
    positions3D,
    uvs: uvs.slice(),
    normals,
    colors,
    indices,
    vertexCount,
    triangleCount: indices.length / 3,
    expanded: false,
  };
}

function createNativeMeshFromMsdfBuffers(
  positionsRaw: unknown,
  uvsRaw: unknown,
  indicesRaw: unknown,
  label?: string,
): NativeMesh | null {
  const built = buildMsdfGeometryCpu(positionsRaw, uvsRaw, indicesRaw, label);
  if (built == null) {
    return null;
  }
  if (built.expanded) {
    const meshHandle = raylibBindings.Mesh.createPointer({
      vertexCount: built.vertexCount,
      triangleCount: built.triangleCount,
      vertices: pointerAddress(built.positions3D),
      texcoords: pointerAddress(built.uvs),
      texcoords2: ZERO_POINTER,
      normals: pointerAddress(built.normals),
      tangents: ZERO_POINTER,
      colors: pointerAddress(built.colors),
      indices: ZERO_POINTER,
      animVertices: ZERO_POINTER,
      animNormals: ZERO_POINTER,
      boneIds: ZERO_POINTER,
      boneWeights: ZERO_POINTER,
      boneMatrices: ZERO_POINTER,
      boneCount: 0,
      vaoId: 0,
      vboId: ZERO_POINTER,
    } as unknown as raylibBindings.Mesh);

    raylib.H.UploadMesh(meshHandle.pointer, false);
    const uploaded = meshHandle.read();
    const sanitized = sanitizeUploadedMesh(uploaded);
    meshHandle.write(sanitized);
    return { mesh: sanitized };
  }

  const meshHandle = raylibBindings.Mesh.createPointer({
    vertexCount: built.vertexCount,
    triangleCount: built.triangleCount,
    vertices: pointerAddress(built.positions3D),
    texcoords: pointerAddress(built.uvs),
    texcoords2: ZERO_POINTER,
    normals: pointerAddress(built.normals),
    tangents: ZERO_POINTER,
    colors: pointerAddress(built.colors),
    indices: pointerAddress(built.indices!),
    animVertices: ZERO_POINTER,
    animNormals: ZERO_POINTER,
    boneIds: ZERO_POINTER,
    boneWeights: ZERO_POINTER,
    boneMatrices: ZERO_POINTER,
    boneCount: 0,
    vaoId: 0,
    vboId: ZERO_POINTER,
  } as unknown as raylibBindings.Mesh);

  raylib.H.UploadMesh(meshHandle.pointer, false);
  const uploaded = meshHandle.read();
  const sanitized = sanitizeUploadedMesh(uploaded);
  meshHandle.write(sanitized);
  return { mesh: sanitized };
}

function toIndexArrayLoose(value: unknown): Uint16Array | Uint32Array {
  if (value instanceof Uint16Array) return value.slice();
  if (value instanceof Uint32Array) return value.slice();
  if (Array.isArray(value)) {
    const max = value.reduce(
      (acc, entry) => Math.max(acc, Number(entry) || 0),
      0,
    );
    return max > 65535
      ? Uint32Array.from(value as ArrayLike<number>)
      : Uint16Array.from(value as ArrayLike<number>);
  }
  if (value != null && typeof value === "object") {
    const maybeLength = (value as { length?: number }).length;
    if (typeof maybeLength === "number") {
      const materialized = Array.from(value as ArrayLike<number>);
      const max = materialized.reduce(
        (acc, entry) => Math.max(acc, Number(entry) || 0),
        0,
      );
      return max > 65535 ? Uint32Array.from(materialized) : Uint16Array.from(materialized);
    }
    const keys = Object.keys(value as Record<string, number>)
      .filter((key) => /^\d+$/.test(key))
      .sort((a, b) => Number(a) - Number(b));
    const max = keys.reduce(
      (acc, key) => Math.max(acc, Number((value as Record<string, number>)[key]) || 0),
      0,
    );
    if (max > 65535) {
      const out = new Uint32Array(keys.length);
      for (let i = 0; i < keys.length; i++) {
        out[i] = Number((value as Record<string, number>)[keys[i]]);
      }
      return out;
    }
    const out = new Uint16Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
      out[i] = Number((value as Record<string, number>)[keys[i]]);
    }
    return out;
  }
  return new Uint16Array(0);
}

function analyzeMsdfIndexTopology(
  indices: Uint16Array | Uint32Array,
  vertexCount: number,
): {
  maxIndex: number;
  minIndex: number;
  indexCount: number;
  vertexCount: number;
} {
  let maxIndex = 0;
  let minIndex = Number.POSITIVE_INFINITY;
  for (let i = 0; i < indices.length; i++) {
    const idx = Number(indices[i] ?? 0);
    if (idx > maxIndex) maxIndex = idx;
    if (idx < minIndex) minIndex = idx;
  }
  if (!Number.isFinite(minIndex)) minIndex = 0;
  return { maxIndex, minIndex, indexCount: indices.length, vertexCount };
}

function assertMsdfTopologyInvariants(
  topology: {
    maxIndex: number;
    minIndex: number;
    indexCount: number;
    vertexCount: number;
  },
  label: string,
): void {
  if (topology.indexCount === 0) {
    throw new Error(`[msdf-assert] ${label}: topology has empty index buffer`);
  }
  if (topology.indexCount % 3 !== 0) {
    throw new Error(
      `[msdf-assert] ${label}: topology index count not multiple of 3: ${topology.indexCount}`,
    );
  }
  if (topology.minIndex < 0 || topology.maxIndex >= topology.vertexCount) {
    throw new Error(
      `[msdf-assert] ${label}: topology index range invalid min=${topology.minIndex} max=${topology.maxIndex} vertices=${topology.vertexCount}`,
    );
  }
}

function expandIndexedMsdfTriangles(
  positions3D: Float32Array,
  uvs: Float32Array,
  indices: Uint16Array | Uint32Array,
): { positions3D: Float32Array; uvs: Float32Array; vertexCount: number } {
  const vertexCount = indices.length;
  const expandedPositions = new Float32Array(vertexCount * 3);
  const expandedUvs = new Float32Array(vertexCount * 2);
  for (let i = 0; i < indices.length; i++) {
    const srcIndex = Number(indices[i] ?? 0);
    expandedPositions[i * 3] = positions3D[srcIndex * 3] ?? 0;
    expandedPositions[i * 3 + 1] = positions3D[srcIndex * 3 + 1] ?? 0;
    expandedPositions[i * 3 + 2] = positions3D[srcIndex * 3 + 2] ?? 0;
    expandedUvs[i * 2] = uvs[srcIndex * 2] ?? 0;
    expandedUvs[i * 2 + 1] = uvs[srcIndex * 2 + 1] ?? 0;
  }
  return { positions3D: expandedPositions, uvs: expandedUvs, vertexCount };
}

function createUiTextGeometryKey(
  text: string,
  geometry: WebXRRaythreeUiSnapshot["texts"][number]["geometry"],
): string {
  if (geometry == null) {
    return text;
  }
  return `${text}\u241f${geometry.positions.length}\u241f${geometry.uvs.length}\u241f${geometry.indices.length}\u241f${geometry.version}\u241f${
    quickFloat32Hash(geometry.positions)
  }\u241f${quickFloat32Hash(geometry.uvs)}\u241f${quickIndexHash(geometry.indices)}`;
}

function quickFloat32Hash(values: Float32Array): string {
  let hash = 2166136261 >>> 0;
  const stride = Math.max(1, Math.floor(values.length / 64));
  for (let i = 0; i < values.length; i += stride) {
    const bits = new Uint32Array(new Float32Array([values[i]]).buffer)[0] ?? 0;
    hash ^= bits;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  hash ^= values.length;
  return hash.toString(16);
}

function quickIndexHash(values: Uint16Array | Uint32Array): string {
  let hash = 2166136261 >>> 0;
  const stride = Math.max(1, Math.floor(values.length / 64));
  for (let i = 0; i < values.length; i += stride) {
    hash ^= Number(values[i] ?? 0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  hash ^= values.length;
  return hash.toString(16);
}

function maybeValidateMsdfGeometry(
  label: string,
  geometry: NonNullable<WebXRRaythreeUiSnapshot["texts"][number]["geometry"]>,
  logged: Set<string>,
): void {
  if (!WEBXR_RAYTHREE_TEXT_ASSERT) {
    return;
  }
  const key = createUiTextGeometryKey(label, geometry);
  if (logged.has(key)) {
    return;
  }
  logged.add(key);
  const positions = geometry.positions;
  const uvs = geometry.uvs;
  const indices = geometry.indices;
  const vertexCount = Math.floor(positions.length / 2);
  if (positions.length % 2 !== 0) {
    throw new Error(
      `[msdf-assert] ${label}: positions length must be even, got ${positions.length}`,
    );
  }
  if (uvs.length !== vertexCount * 2) {
    throw new Error(
      `[msdf-assert] ${label}: uv length mismatch expected=${vertexCount * 2} got=${uvs.length}`,
    );
  }
  if (indices.length % 3 !== 0) {
    throw new Error(
      `[msdf-assert] ${label}: index length must be multiple of 3, got ${indices.length}`,
    );
  }
  let maxIndex = 0;
  for (let i = 0; i < indices.length; i++) {
    const idx = Number(indices[i] ?? 0);
    if (idx > maxIndex) maxIndex = idx;
  }
  if (maxIndex >= vertexCount) {
    throw new Error(
      `[msdf-assert] ${label}: index out of bounds max=${maxIndex} vertexCount=${vertexCount}`,
    );
  }
  for (let i = 0; i < uvs.length; i += 2) {
    const u = uvs[i] ?? 0;
    const v = uvs[i + 1] ?? 0;
    if (u < -0.001 || u > 1.001 || v < -0.001 || v > 1.001) {
      throw new Error(
        `[msdf-assert] ${label}: uv out of range at i=${i / 2} uv=(${u},${v})`,
      );
    }
  }
  debugLog(
    `msdf-assert ok text="${label}" vertices=${vertexCount} triangles=${indices.length / 3} ` +
      `uvHash=${quickFloat32Hash(uvs)} posHash=${quickFloat32Hash(positions)}`,
  );
}

function assertMsdfConversionInvariants(
  positions2D: Float32Array,
  positions3D: Float32Array,
  uvs: Float32Array,
  indices: Uint16Array,
  label: string,
): void {
  const vertexCount = Math.floor(positions2D.length / 2);
  if (positions3D.length !== vertexCount * 3) {
    throw new Error(
      `[msdf-assert] ${label}: converted position length mismatch expected=${
        vertexCount * 3
      } got=${positions3D.length}`,
    );
  }
  if (uvs.length !== vertexCount * 2) {
    throw new Error(
      `[msdf-assert] ${label}: converted uv length mismatch expected=${
        vertexCount * 2
      } got=${uvs.length}`,
    );
  }
  if (indices.length === 0) {
    throw new Error(`[msdf-assert] ${label}: converted index buffer is empty`);
  }
  for (let i = 0; i < vertexCount; i++) {
    const px = positions2D[i * 2] ?? 0;
    const py = positions2D[i * 2 + 1] ?? 0;
    const rx = positions3D[i * 3] ?? 0;
    const ry = positions3D[i * 3 + 1] ?? 0;
    const rz = positions3D[i * 3 + 2] ?? 0;
    if (
      Math.abs(px - rx) > 1e-6 || Math.abs(py - ry) > 1e-6 ||
      Math.abs(rz) > 1e-6
    ) {
      throw new Error(
        `[msdf-assert] ${label}: position conversion mismatch i=${i} src=(${px},${py}) dst=(${rx},${ry},${rz})`,
      );
    }
  }
}

function createNativeMesh(asset: GeometryAsset): NativeMesh | null {
  const prepared = prepareGeometryBuffers(asset);
  if (!prepared) {
    return null;
  }
  const extra = (key: string, width: number) => {
    const a = asset.attributes[key];
    return a?.itemSize === width && a.count === prepared.vertexCount &&
        (!asset.index || prepared.indices)
      ? toFloat32Array(a.array)
      : null;
  };
  const uv1 = extra("uv1", 2);
  const tangent = extra("tangent", 4);
  const meshHandle = raylibBindings.Mesh.createPointer({
    vertexCount: prepared.vertexCount,
    triangleCount: prepared.triangleCount,
    vertices: pointerAddress(prepared.vertices),
    texcoords: pointerAddress(prepared.texcoords),
    texcoords2: uv1 ? pointerAddress(uv1) : ZERO_POINTER,
    normals: pointerAddress(prepared.normals),
    tangents: tangent ? pointerAddress(tangent) : ZERO_POINTER,
    colors: pointerAddress(prepared.colors),
    indices: prepared.indices === null ? ZERO_POINTER : pointerAddress(prepared.indices),
    animVertices: ZERO_POINTER,
    animNormals: ZERO_POINTER,
    boneIds: ZERO_POINTER,
    boneWeights: ZERO_POINTER,
    boneMatrices: ZERO_POINTER,
    boneCount: 0,
    vaoId: 0,
    vboId: ZERO_POINTER,
  } as unknown as raylibBindings.Mesh);

  raylib.H.UploadMesh(meshHandle.pointer, false);
  const uploaded = meshHandle.read();
  const sanitized = sanitizeUploadedMesh(uploaded);
  meshHandle.write(sanitized);
  const probes = Number(/PetPlayProbes:(\d+)$/.exec(asset.debugLabel ?? "")?.[1] ?? 0);
  return probes > 0
    ? {
      mesh: sanitized,
      avatarProbes: Float32Array.from(asset.attributes.position.array.subarray(0, probes * 3)),
    }
    : { mesh: sanitized };
}

function sanitizeUploadedMesh(mesh: raylibBindings.Mesh): raylibBindings.Mesh {
  const hasIndices = (mesh.indices as unknown as bigint) !== ZERO_POINTER;
  return {
    ...mesh,
    vertices: ZERO_POINTER,
    texcoords: ZERO_POINTER,
    texcoords2: ZERO_POINTER,
    normals: ZERO_POINTER,
    tangents: ZERO_POINTER,
    colors: ZERO_POINTER,
    // DrawMesh() uses mesh.indices != NULL to choose indexed rendering path.
    indices: hasIndices ? 1n : ZERO_POINTER,
    animVertices: ZERO_POINTER,
    animNormals: ZERO_POINTER,
    boneIds: ZERO_POINTER,
    boneWeights: ZERO_POINTER,
    boneMatrices: ZERO_POINTER,
  } as unknown as raylibBindings.Mesh;
}

const RL_MESH_VBO_COUNT = 7;

function unloadUploadedMeshGpuOnly(mesh: raylibBindings.Mesh): void {
  const symbols = getUiRlglSymbols();
  if (mesh.vaoId > 0) {
    symbols.rlUnloadVertexArray(mesh.vaoId);
  }
  const vboPointer = pointerFromAddress(mesh.vboId);
  if (vboPointer !== null) {
    const raw = new Deno.UnsafePointerView(vboPointer).getArrayBuffer(
      RL_MESH_VBO_COUNT * 4,
    );
    const view = new DataView(raw);
    for (let i = 0; i < RL_MESH_VBO_COUNT; i++) {
      const id = view.getUint32(i * 4, true);
      if (id > 0) {
        symbols.rlUnloadVertexBuffer(id);
      }
    }
    raylib.H.MemFree(vboPointer);
  }
}

type PreparedGeometryBuffers = {
  vertexCount: number;
  triangleCount: number;
  vertices: Float32Array;
  texcoords: Float32Array;
  normals: Float32Array;
  colors: Uint8Array;
  indices: Uint16Array | null;
};

/** CPU preparation, exported for geometry/colour compatibility checks without a GL context. */
export function prepareGeometryBuffers(
  asset: GeometryAsset,
): PreparedGeometryBuffers | null {
  const position = asset.attributes.position;
  if (
    position === undefined ||
    position.itemSize !== 3 ||
    position.count <= 0
  ) {
    return null;
  }

  const texcoord = asset.attributes.uv;
  const normal = asset.attributes.normal;
  const color = asset.attributes.color;

  // Raylib supports unsigned-short indices. Keep small indexed meshes indexed instead of
  // expanding the live depth grid's shared vertices sixfold on every update.
  const nativeIndex = asset.index !== undefined && position.count <= 65536 &&
      indicesBelow(asset.index.array, position.count)
    ? Uint16Array.from(asset.index.array)
    : null;
  if (asset.index !== undefined && nativeIndex === null) {
    return expandIndexedGeometry(asset, position, texcoord, normal, color);
  }

  const vertexCount = position.count;
  if ((nativeIndex?.length ?? vertexCount) % 3 !== 0) {
    return null;
  }
  const vertices = toFloat32Array(position.array);
  const texcoords = texcoord === undefined
    ? new Float32Array(vertexCount * 2)
    : toFloat32Array(texcoord.array);
  const normals = normal === undefined
    ? new Float32Array(vertexCount * 3)
    : toFloat32Array(normal.array);
  const colors = color === undefined
    ? buildOpaqueWhiteColors(vertexCount)
    : colorAttributeToSrgbBytes(color, vertexCount);

  return {
    vertexCount,
    triangleCount: (nativeIndex?.length ?? vertexCount) / 3,
    vertices,
    texcoords,
    normals,
    colors,
    indices: nativeIndex,
  };
}

function describeGeometryAttributes(asset: GeometryAsset): string {
  const parts = Object.entries(asset.attributes).map(([name, attribute]) =>
    `${name}[itemSize=${attribute.itemSize},count=${attribute.count},type=${attribute.componentType}]`
  );
  return parts.join(", ");
}

function expandIndexedGeometry(
  asset: GeometryAsset,
  position: GeometryAttributeAsset,
  texcoord: GeometryAttributeAsset | undefined,
  normal: GeometryAttributeAsset | undefined,
  color: GeometryAttributeAsset | undefined,
): PreparedGeometryBuffers {
  const index = asset.index;
  if (index === undefined) {
    throw new Error(
      `Geometry ${asset.id} requested indexed expansion without an index buffer.`,
    );
  }

  const expandedVertexCount = index.count;
  const positions = new Float32Array(expandedVertexCount * 3);
  const texcoords = new Float32Array(expandedVertexCount * 2);
  const normals = new Float32Array(expandedVertexCount * 3);
  const colors = new Uint8Array(expandedVertexCount * 4);
  const sourceColors = color === undefined
    ? null
    : colorAttributeToSrgbBytes(color, position.count);

  for (let expanded = 0; expanded < index.count; expanded++) {
    const source = index.array[expanded];
    // Live depth changes every frame: avoid allocating one tuple per expanded vertex.
    const p = expanded * 3, s = source * 3;
    positions[p] = position.array[s];
    positions[p + 1] = position.array[s + 1];
    positions[p + 2] = position.array[s + 2];
    if (texcoord !== undefined) {
      texcoords[expanded * 2] = texcoord.array[source * 2];
      texcoords[expanded * 2 + 1] = texcoord.array[source * 2 + 1];
    }
    if (normal !== undefined) {
      normals[p] = normal.array[s];
      normals[p + 1] = normal.array[s + 1];
      normals[p + 2] = normal.array[s + 2];
    }
    if (sourceColors !== null) {
      for (let c = 0; c < 4; c++) colors[expanded * 4 + c] = sourceColors[source * 4 + c];
    } else {
      colors.fill(255, expanded * 4, expanded * 4 + 4);
    }
  }

  return {
    vertexCount: expandedVertexCount,
    triangleCount: expandedVertexCount / 3,
    vertices: positions,
    texcoords,
    normals,
    colors,
    indices: null,
  };
}

function toFloat32Array(array: ArrayLike<number>): Float32Array {
  return array instanceof Float32Array ? array.slice() : Float32Array.from(array);
}

/** Linear 0..1 → sRGB-encoded 0..255, the space `MaterialAsset.baseColor` and the shaders use. */
function linearToSrgbByte(value: number): number {
  const v = Math.min(1, Math.max(0, value));
  const encoded = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(encoded * 255);
}

const INTEGER_COLOR_MAX: Record<string, number> = {
  Uint8Array: 255,
  Uint8ClampedArray: 255,
  Uint16Array: 65535,
  Uint32Array: 4294967295,
  Int8Array: 127,
  Int16Array: 32767,
  Int32Array: 2147483647,
};

/**
 * A Three `color` attribute as RGBA bytes per vertex. Three keeps vertex colours linear (RGB or
 * RGBA, floats or normalized integers); they are encoded to sRGB here like the material's base
 * colour, so `baseColor * vertexColor` in the shaders matches Three's linear product closely.
 */
function colorAttributeToSrgbBytes(
  attribute: GeometryAttributeAsset,
  vertexCount: number,
): Uint8Array {
  const out = new Uint8Array(vertexCount * 4);
  const size = attribute.itemSize;
  const array = attribute.array;
  const max = attribute.normalized ? INTEGER_COLOR_MAX[attribute.componentType] ?? 1 : 1;
  for (let v = 0; v < vertexCount; v++) {
    const at = v * size;
    for (let c = 0; c < 3; c++) {
      out[v * 4 + c] = linearToSrgbByte(Number(array[at + c] ?? 1) / max);
    }
    out[v * 4 + 3] = size >= 4
      ? Math.round(Math.min(1, Math.max(0, Number(array[at + 3] ?? max) / max)) * 255)
      : 255;
  }
  return out;
}

function buildOpaqueWhiteColors(vertexCount: number): Uint8Array {
  return new Uint8Array(vertexCount * 4).fill(255);
}

/** Every index addresses a vertex (and so fits 16 bits when `count` ≤ 65536). */
function indicesBelow(indices: ArrayLike<number>, count: number): boolean {
  for (let i = 0; i < indices.length; i++) if (!(indices[i] < count)) return false;
  return true;
}

function isInstancedInstance(
  instance: RenderInstance | InstancedRenderInstance,
): instance is InstancedRenderInstance {
  return instance.kind === "instancedMesh";
}

function voidPointerToBigint(p: raylibBindings.VoidPointer): bigint {
  if (typeof p === "bigint") {
    return p;
  }
  return Deno.UnsafePointer.value(p as Deno.PointerValue<unknown>);
}

function pointerAddress(value: unknown): bigint {
  const pointer = Deno.UnsafePointer.of(value as BufferSource);
  if (pointer === null) {
    return ZERO_POINTER;
  }
  return Deno.UnsafePointer.value(pointer);
}

function bufferPointer(value: unknown): raylibBindings.VoidPointer {
  return (Deno.UnsafePointer.of(value as BufferSource) ??
    ZERO_POINTER) as unknown as raylibBindings.VoidPointer;
}

function pointerFromAddress(address: unknown): Deno.PointerValue<unknown> {
  if (typeof address !== "bigint" || address === ZERO_POINTER) {
    return null;
  }
  return Deno.UnsafePointer.create(address);
}

function toRaylibColor(
  rgba: [number, number, number, number],
): raylibBindings.Color {
  return {
    r: Math.max(0, Math.min(255, Math.round(rgba[0]))),
    g: Math.max(0, Math.min(255, Math.round(rgba[1]))),
    b: Math.max(0, Math.min(255, Math.round(rgba[2]))),
    a: Math.max(0, Math.min(255, Math.round(rgba[3]))),
  };
}

function setShaderVec3(
  shader: raylibBindings.Shader,
  location: number,
  value: [number, number, number],
): void {
  if (location < 0) {
    return;
  }
  const vec = new Float32Array(value);
  rlFast.SetShaderValue(
    shader,
    location,
    Deno.UnsafePointer.of(vec),
    raylibBindings.ShaderUniformDataType.SHADER_UNIFORM_VEC3,
  );
}

const shaderIntScratch = new Int32Array(1);
function setShaderInt(shader: raylibBindings.Shader, location: number, value: number): void {
  if (location < 0) {
    return;
  }
  shaderIntScratch[0] = value;
  rlFast.SetShaderValue(
    shader,
    location,
    Deno.UnsafePointer.of(shaderIntScratch),
    raylibBindings.ShaderUniformDataType.SHADER_UNIFORM_INT,
  );
}

function setShaderFloat(
  shader: raylibBindings.Shader,
  location: number,
  value: number,
): void {
  if (location < 0) {
    return;
  }
  const scalar = new Float32Array([value]);
  rlFast.SetShaderValue(
    shader,
    location,
    Deno.UnsafePointer.of(scalar),
    raylibBindings.ShaderUniformDataType.SHADER_UNIFORM_FLOAT,
  );
}

function setShaderVec4(
  shader: raylibBindings.Shader,
  location: number,
  value: [number, number, number, number],
): void {
  if (location < 0) {
    return;
  }
  const vec = new Float32Array(value);
  rlFast.SetShaderValue(
    shader,
    location,
    Deno.UnsafePointer.of(vec),
    raylibBindings.ShaderUniformDataType.SHADER_UNIFORM_VEC4,
  );
}

function debugLog(message: string): void {
  if (!WEBXR_RAYTHREE_DEBUG) {
    return;
  }
  LogChannel.log("webxrraythree", `[webxr-raythree] ${message}`);
}

type UiRlglSymbols = {
  rlUnloadVertexArray: {
    parameters: ["u32"];
    result: "void";
  };
  rlUnloadVertexBuffer: {
    parameters: ["u32"];
    result: "void";
  };
  rlDisableDepthTest: {
    parameters: [];
    result: "void";
  };
  rlEnableDepthTest: {
    parameters: [];
    result: "void";
  };
  rlDisableDepthMask: {
    parameters: [];
    result: "void";
  };
  rlEnableDepthMask: {
    parameters: [];
    result: "void";
  };
  rlDisableBackfaceCulling: {
    parameters: [];
    result: "void";
  };
  rlEnableBackfaceCulling: {
    parameters: [];
    result: "void";
  };
  /** Sets `glPolygonMode` to `GL_LINE` (desktop GL only; no-op on GLES). */
  rlEnableWireMode: {
    parameters: [];
    result: "void";
  };
  rlDisableWireMode: {
    parameters: [];
    result: "void";
  };
  rlColorMask: {
    parameters: ["bool", "bool", "bool", "bool"];
    result: "void";
  };
};

function getUiRlglSymbols(): Deno.DynamicLibrary<UiRlglSymbols>["symbols"] {
  return raylibBindings.getRaylibSymbols() as unknown as Deno.DynamicLibrary<
    UiRlglSymbols
  >["symbols"];
}

function setUiDepthMaskEnabled(enabled: boolean): void {
  const symbols = getUiRlglSymbols();
  if (enabled) {
    symbols.rlEnableDepthMask();
    return;
  }
  symbols.rlDisableDepthMask();
}

function setUiDepthTestEnabled(enabled: boolean): void {
  const symbols = getUiRlglSymbols();
  if (enabled) {
    symbols.rlEnableDepthTest();
    return;
  }
  symbols.rlDisableDepthTest();
}

function setUiBackfaceCullingEnabled(enabled: boolean): void {
  const symbols = getUiRlglSymbols();
  if (enabled) {
    symbols.rlEnableBackfaceCulling();
    return;
  }
  symbols.rlDisableBackfaceCulling();
}

function setUiColorMaskEnabled(enabled: boolean): void {
  getUiRlglSymbols().rlColorMask(enabled, enabled, enabled, enabled);
}

/** Toggles `rlEnableWireMode` / `rlDisableWireMode` (desktop GL; no-op on GLES). */
function setWireModeEnabled(enabled: boolean): void {
  const symbols = getUiRlglSymbols();
  if (enabled) {
    symbols.rlEnableWireMode();
    return;
  }
  symbols.rlDisableWireMode();
}

const LIGHTING_VERTEX_SHADER = /*glsl*/ `#version 330
in vec3 vertexPosition;
in vec2 vertexTexCoord;
in vec3 vertexNormal;
in vec4 vertexColor;

uniform mat4 mvp;
uniform mat4 matModel;

out vec3 fragPosition;
out vec3 fragNormal;
out vec2 fragTexCoord;
out vec4 fragColor;

void main() {
  vec4 worldPosition = matModel * vec4(vertexPosition, 1.0);
  fragPosition = worldPosition.xyz;
  fragNormal = normalize(mat3(transpose(inverse(matModel))) * vertexNormal);
  fragTexCoord = vertexTexCoord;
  fragColor = vertexColor;
  gl_Position = mvp * vec4(vertexPosition, 1.0);
}
`;

const LIGHTING_FRAGMENT_SHADER = /*glsl*/ `#version 330
in vec3 fragPosition;
in vec3 fragNormal;
in vec2 fragTexCoord;
in vec4 fragColor;

uniform sampler2D texture0;
uniform vec4 uBaseColor;
uniform vec3 uLightPosition;
uniform vec3 uLightColor;
uniform vec3 uAmbientColor;
uniform vec3 uViewPosition;
uniform float uLightIntensity;
uniform float uLightRange;
uniform float uVertexColors;
// VRChat's lighting at the wearer (vrchatDepth/environmentLighting.ts): Unity's probe SH and main
// light in Unity world space, linear; uEnvX..Z turn a tracking-space normal into Unity's frame.
uniform float uEnvEnabled;
uniform vec4 uSHAr, uSHAg, uSHAb, uSHBr, uSHBg, uSHBb;
uniform vec3 uSHC;
uniform vec3 uEnvX, uEnvY, uEnvZ;
uniform vec3 uMainDir;
uniform vec3 uMainColor;
// Tracking position → Unity world: mat3(uEnvX..Z) * (p - uEnvOrigin) / uEnvScale. Unity's four
// per-vertex point lights (unity_4LightPosX0.., unity_4LightAtten0, unity_LightColor[0..3]).
uniform vec3 uEnvOrigin;
uniform float uEnvScale;
uniform vec4 uVLX, uVLY, uVLZ, uVLAtten;
uniform vec3 uVLColor0, uVLColor1, uVLColor2, uVLColor3;
${LIGHT_VOLUME_GLSL}

out vec4 finalColor;

vec3 shadeSH9(vec3 n) {
  vec4 n1 = vec4(n, 1.0);
  vec3 x1 = vec3(dot(uSHAr, n1), dot(uSHAg, n1), dot(uSHAb, n1));
  vec4 vB = n.xyzz * n.yzzx;
  vec3 x2 = vec3(dot(uSHBr, vB), dot(uSHBg, vB), dot(uSHBb, vB));
  return max(x1 + x2 + uSHC * (n.x * n.x - n.y * n.y), vec3(0.0));
}
// Unity's Shade4PointLights.
vec3 shade4PointLights(vec3 pos, vec3 n) {
  vec4 toX = uVLX - pos.x, toY = uVLY - pos.y, toZ = uVLZ - pos.z;
  vec4 lengthSq = max(toX * toX + toY * toY + toZ * toZ, vec4(0.000001));
  vec4 ndotl = max((toX * n.x + toY * n.y + toZ * n.z) * inversesqrt(lengthSq), vec4(0.0));
  vec4 diff = ndotl / (1.0 + lengthSq * uVLAtten);
  return uVLColor0 * diff.x + uVLColor1 * diff.y + uVLColor2 * diff.z + uVLColor3 * diff.w;
}
vec3 srgbToLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
vec3 linearToSrgb(vec3 c) {
  c = max(c, vec3(0.0));
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}

void main() {
  vec4 albedo = texture(texture0, fragTexCoord) * uBaseColor * mix(vec4(1.0), fragColor, uVertexColors);
  if (albedo.a <= 0.001) discard;
  vec3 normal = normalize(fragNormal);
  vec3 lightVector = uLightPosition - fragPosition;
  float lightDistance = max(length(lightVector), 0.0001);
  vec3 lightDirection = lightVector / lightDistance;

  float attenuation = 1.0 / (1.0 + 0.09 * lightDistance + 0.032 * lightDistance * lightDistance);
  if (uLightRange > 0.0) {
    attenuation *= clamp(1.0 - (lightDistance / uLightRange), 0.0, 1.0);
  }

  float diffuse = max(dot(normal, lightDirection), 0.0);
  vec3 viewDirection = normalize(uViewPosition - fragPosition);
  vec3 halfVector = normalize(lightDirection + viewDirection);
  float specular = pow(max(dot(normal, halfVector), 0.0), 24.0) * 0.18;

  vec3 local = uLightColor * (diffuse + specular) * uLightIntensity * attenuation;
  if (uEnvEnabled > 0.5) {
    // As Unity's ForwardBase diffuse: albedo * (ShadeSH9(n) + _LightColor0 * max(n·l, 0)), in
    // linear. The world's lighting replaces PetPlay's own lights: those are tuned for the bare
    // overlay and outshine any VRChat world (saturated white over the chamber's L0 0.36).
    mat3 toUnity = mat3(uEnvX, uEnvY, uEnvZ);
    vec3 n = normalize(toUnity * normal);
    vec3 pos = toUnity * ((fragPosition - uEnvOrigin) / uEnvScale);
    vec3 world = shadeVolumes(pos, n, shadeSH9(n)) + uMainColor * max(dot(n, uMainDir), 0.0) + shade4PointLights(pos, n);
    finalColor = vec4(linearToSrgb(srgbToLinear(albedo.rgb) * world), albedo.a);
    return;
  }
  vec3 lighting = uAmbientColor + local;
  finalColor = vec4(albedo.rgb * lighting, albedo.a);
}
`;

// Raylib's default shader, plus Three's vertexColors switch: unlit meshes ignore a colour
// attribute unless their material asks for it.
const UNLIT_VERTEX_SHADER = /*glsl*/ `#version 330
in vec3 vertexPosition;
in vec2 vertexTexCoord;
in vec4 vertexColor;

uniform mat4 mvp;

out vec2 fragTexCoord;
out vec4 fragColor;

void main() {
  fragTexCoord = vertexTexCoord;
  fragColor = vertexColor;
  gl_Position = mvp * vec4(vertexPosition, 1.0);
}
`;

const UNLIT_FRAGMENT_SHADER = /*glsl*/ `#version 330
in vec2 fragTexCoord;
in vec4 fragColor;

uniform sampler2D texture0;
uniform vec4 colDiffuse;
uniform float uVertexColors;

out vec4 finalColor;

void main() {
  finalColor = texture(texture0, fragTexCoord) * colDiffuse * mix(vec4(1.0), fragColor, uVertexColors);
}
`;

const UI_PANEL_VERTEX_SHADER = /*glsl*/ `#version 330
in vec3 vertexPosition;
in vec2 vertexTexCoord;
in vec3 vertexNormal;
in vec4 vertexColor;

uniform mat4 mvp;
uniform mat4 uWorld;

out vec2 fragUv;
out vec3 vWorldPos;

void main() {
  fragUv = vertexTexCoord;
  vWorldPos = (uWorld * vec4(vertexPosition, 1.0)).xyz;
  gl_Position = mvp * vec4(vertexPosition, 1.0);
}
`;

const UI_PANEL_FRAGMENT_SHADER = /*glsl*/ `#version 330
in vec2 fragUv;
in vec3 vWorldPos;
out vec4 finalColor;

uniform mat4 uClipping;
uniform vec4 uBackgroundColor;
uniform vec4 uBorderColor;
uniform vec4 uBorderSize;
uniform vec4 uBorderRadius;
uniform vec2 uDimensions;
uniform float uDepthOffset;
// Optional image fill. With uHasTexture at 0 this shader behaves exactly as it
// did before, so panels and images share one rounded-rect/border/clip path and
// an image's corners cannot drift from a panel's.
uniform sampler2D texture0;
uniform float uHasTexture;
// xy = uv scale, zw = uv offset. Computed CPU-side so the image can cover its
// panel -- keeping its aspect ratio -- instead of stretching to fit.
uniform vec4 uUvTransform;

float min4(vec4 value) {
  vec2 tmp = min(value.xy, value.zw);
  return min(tmp.x, tmp.y);
}

float max4(vec4 value) {
  vec2 tmp = max(value.xy, value.zw);
  return max(tmp.x, tmp.y);
}

vec2 radiusDistance(float radius, vec2 outside, vec2 border, vec2 borderSize) {
  vec2 outerRadius = vec2(radius);
  vec2 innerRadius = max(vec2(0.0), outerRadius - borderSize);
  vec2 radiusWeightUnnorm = abs(innerRadius - border);
  float sum = radiusWeightUnnorm.x + radiusWeightUnnorm.y;
  vec2 radiusWeight = sum > 0.0 ? radiusWeightUnnorm / sum : vec2(0.5);
  return vec2(
    radius - distance(outside, outerRadius),
    dot(radiusWeight, innerRadius) - distance(border, innerRadius)
  );
}

vec2 calculateCornerIntersection(float cornerRadius, vec2 borderSizes, float aspectRatio) {
  float tmp1 = cornerRadius - borderSizes.y;
  vec2 xIntersection = vec2(tmp1, tmp1 / aspectRatio);

  float tmp2 = cornerRadius - borderSizes.x;
  vec2 yIntersection = vec2(tmp2 * aspectRatio, tmp2);

  return min(xIntersection, yIntersection);
}

void main() {
  vec4 plane;
  float distanceToPlane;
  float planeDistanceGradient;
  float clipOpacity = 1.0;
  for (int i = 0; i < 4; i++) {
    plane = uClipping[i];
    distanceToPlane = dot(vWorldPos, plane.xyz) + plane.w;
    planeDistanceGradient = fwidth(distanceToPlane) * 0.5;
    clipOpacity *= smoothstep(-planeDistanceGradient, planeDistanceGradient, distanceToPlane);
    if (clipOpacity < 0.01) {
      discard;
    }
  }

  vec2 dimensions = max(uDimensions, vec2(0.0001));
  float aspectRatio = dimensions.x / dimensions.y;
  vec4 borderSize = uBorderSize / dimensions.yyyy;
  vec2 uvFlipped = vec2(fragUv.x, 1.0 - fragUv.y);

  vec4 vOutsideDistance = vec4(
    uvFlipped.y,
    (1.0 - uvFlipped.x) * aspectRatio,
    1.0 - uvFlipped.y,
    uvFlipped.x * aspectRatio
  );
  vec4 vBorderDistance = vOutsideDistance - borderSize;
  vec2 distanceValues = vec2(min4(vOutsideDistance), min4(vBorderDistance));

  vec4 negateBorderDistance = vec4(1.0) - vBorderDistance;
  float maxWeight = max4(negateBorderDistance);
  vec4 borderWeight = step(maxWeight, negateBorderDistance);
  vec4 insideBorder = vec4(0.0);

  vec2 cornerPos;
  float cornerRadius;
  vec2 cornerBorderSizes;

  if (all(lessThan(vOutsideDistance.wx, uBorderRadius.xx))) {
    cornerPos = vOutsideDistance.wx;
    cornerRadius = uBorderRadius.x;
    cornerBorderSizes = borderSize.wx;
    distanceValues = radiusDistance(cornerRadius, cornerPos, vBorderDistance.wx, cornerBorderSizes);
    vec2 lineIntersection = calculateCornerIntersection(cornerRadius, cornerBorderSizes, aspectRatio);
    insideBorder.wx = max(vec2(0.0), lineIntersection - vBorderDistance.wx);
  } else if (all(lessThan(vOutsideDistance.yx, uBorderRadius.yy))) {
    cornerPos = vOutsideDistance.yx;
    cornerRadius = uBorderRadius.y;
    cornerBorderSizes = borderSize.yx;
    distanceValues = radiusDistance(cornerRadius, cornerPos, vBorderDistance.yx, cornerBorderSizes);
    vec2 lineIntersection = calculateCornerIntersection(cornerRadius, cornerBorderSizes, aspectRatio);
    insideBorder.yx = max(vec2(0.0), lineIntersection - vBorderDistance.yx);
  } else if (all(lessThan(vOutsideDistance.yz, uBorderRadius.zz))) {
    cornerPos = vOutsideDistance.yz;
    cornerRadius = uBorderRadius.z;
    cornerBorderSizes = borderSize.yz;
    distanceValues = radiusDistance(cornerRadius, cornerPos, vBorderDistance.yz, cornerBorderSizes);
    vec2 lineIntersection = calculateCornerIntersection(cornerRadius, cornerBorderSizes, aspectRatio);
    insideBorder.yz = max(vec2(0.0), lineIntersection - vBorderDistance.yz);
  } else if (all(lessThan(vOutsideDistance.zw, uBorderRadius.ww))) {
    cornerPos = vOutsideDistance.zw;
    cornerRadius = uBorderRadius.w;
    cornerBorderSizes = borderSize.zw;
    distanceValues = radiusDistance(cornerRadius, cornerPos, vBorderDistance.zw, cornerBorderSizes);
    vec2 lineIntersection = calculateCornerIntersection(cornerRadius, cornerBorderSizes, aspectRatio);
    insideBorder.zw = max(vec2(0.0), lineIntersection - vBorderDistance.zw);
  }

  float insideBorderSum = dot(insideBorder, vec4(1.0));
  if (insideBorderSum > 0.0) {
    borderWeight = insideBorder / insideBorderSum;
  }

  vec2 distanceGradient = fwidth(distanceValues);
  float outer = smoothstep(-distanceGradient.x, distanceGradient.x, distanceValues.x);
  float inner = smoothstep(-distanceGradient.y, distanceGradient.y, distanceValues.y);
  float transition = 1.0 - step(0.1, outer - inner) * (1.0 - inner);

  float fullBackgroundOpacity = uBackgroundColor.a;
  float fullBorderOpacity = min(1.0, uBorderColor.a + fullBackgroundOpacity);
  float outOpacity = clipOpacity * outer * mix(fullBorderOpacity, fullBackgroundOpacity, transition);
  if (outOpacity < 0.01) {
    discard;
  }

  vec3 mainColor = uBackgroundColor.rgb;
  if (uHasTexture > 0.5) {
    // uvFlipped exists for the SDF's coordinate convention; sampling wants the
    // raw uv, since raylib uploads PNG rows top-down. Using the flipped one
    // mirrors the image vertically. (No backticks in here: this whole shader is
    // a JS template literal and one would terminate it.)
    vec2 texUv = fragUv * uUvTransform.xy + uUvTransform.zw;
    if (texUv.x < 0.0 || texUv.x > 1.0 || texUv.y < 0.0 || texUv.y > 1.0) {
      discard;
    }
    vec4 texel = texture(texture0, texUv);
    mainColor = uHasTexture > 1.5 ? uBackgroundColor.rgb : (texel.rgb * uBackgroundColor.rgb);
    outOpacity *= texel.a;
    if (outOpacity < 0.01) {
      discard;
    }
  }
  float borderMix = uBorderColor.a / max(fullBorderOpacity, 0.001);
  vec3 rgb = mix(mix(mainColor, uBorderColor.rgb, borderMix), mainColor, transition);
  gl_FragDepth = max(0.0, gl_FragCoord.z - uDepthOffset);
  finalColor = vec4(rgb, outOpacity);
}
`;

const UI_TEXT_VERTEX_SHADER = /*glsl*/ `#version 330
in vec3 vertexPosition;
in vec2 vertexTexCoord;

uniform mat4 mvp;

out vec2 fragUv;

void main() {
  fragUv = vertexTexCoord;
  gl_Position = mvp * vec4(vertexPosition, 1.0);
}
`;

const UI_TEXT_FRAGMENT_SHADER = /*glsl*/ `#version 330
in vec2 fragUv;
out vec4 finalColor;

uniform sampler2D texture0;
uniform vec4 uTint;

float median(float r, float g, float b) {
  return max(min(r, g), min(max(r, g), b));
}

void main() {
  vec3 msd = texture(texture0, fragUv).rgb;
  float sigDist = median(msd.r, msd.g, msd.b) - 0.5;
  float alpha = clamp(sigDist / fwidth(sigDist) + 0.5, 0.0, 1.0);
  if (alpha < 0.01) discard;
  finalColor = vec4(uTint.rgb, uTint.a * alpha);
}
`;

const UI_TEXT_BATCH_VERTEX_SHADER = /*glsl*/ `#version 330
in vec3 vertexPosition;
in vec3 vertexNormal;
in vec2 vertexTexCoord;
in vec4 vertexColor;
out vec2 fragUv;
out vec4 fragTint;
uniform mat4 mvp;
void main() {
  fragUv = vertexTexCoord;
  gl_Position = mvp * vec4(vertexPosition, 1.0);
  // Mesh u8 colors are already normalized 0-1 in the pipe; do not divide by 255 again.
  fragTint = vertexColor;
}
`;

const UI_TEXT_BATCH_FRAGMENT_SHADER = /*glsl*/ `#version 330
in vec2 fragUv;
in vec4 fragTint;
out vec4 finalColor;
uniform sampler2D texture0;
float median(float r, float g, float b) {
  return max(min(r, g), min(max(r, g), b));
}
void main() {
  vec3 msd = texture(texture0, fragUv).rgb;
  float sigDist = median(msd.r, msd.g, msd.b) - 0.5;
  float alpha = clamp(sigDist / fwidth(sigDist) + 0.5, 0.0, 1.0);
  if (alpha < 0.01) discard;
  finalColor = vec4(fragTint.rgb, fragTint.a * alpha);
}
`;

const UI_PANEL_BATCH_VERTEX_SHADER = /*glsl*/ `#version 330
in vec3 vertexPosition;
in vec2 vertexTexCoord;
in vec4 vertexColor;
uniform mat4 mvp;
uniform int uRowOffset;
out vec2 fragUv;
out vec3 vWorldPos;
flat out int vPanelId;
void main() {
  fragUv = vertexTexCoord;
  vWorldPos = vertexPosition;
  // One batched tri-list quad = 6 non-indexed verts. Row in uPanelData must match
  // packed panel N (see packUikitPanelRow). Do not encode N in vertexColor (unreliable).
  // Runs share one frame texture; uRowOffset is this run's first row.
  vPanelId = uRowOffset + gl_VertexID / 6;
  gl_Position = mvp * vec4(vertexPosition, 1.0);
}
`;

const UI_PANEL_BATCH_FRAGMENT_SHADER = /*glsl*/ `#version 330
in vec2 fragUv;
in vec3 vWorldPos;
flat in int vPanelId;
out vec4 finalColor;
/* Panel float data: bound via material albedo so DrawMesh glBindTexture runs (see drawUiPanelOp). */
uniform sampler2D texture0;

float min4(vec4 value) {
  vec2 tmp = min(value.xy, value.zw);
  return min(tmp.x, tmp.y);
}
float max4(vec4 value) {
  vec2 tmp = max(value.xy, value.zw);
  return max(tmp.x, tmp.y);
}
vec2 radiusDistance(float radius, vec2 outside, vec2 border, vec2 borderSize) {
  vec2 outerRadius = vec2(radius);
  vec2 innerRadius = max(vec2(0.0), outerRadius - borderSize);
  vec2 radiusWeightUnnorm = abs(innerRadius - border);
  float sum = radiusWeightUnnorm.x + radiusWeightUnnorm.y;
  vec2 radiusWeight = sum > 0.0 ? radiusWeightUnnorm / sum : vec2(0.5);
  return vec2(
    radius - distance(outside, outerRadius),
    dot(radiusWeight, innerRadius) - distance(border, innerRadius)
  );
}
vec2 calculateCornerIntersection(float cornerRadius, vec2 borderSizes, float aspectRatio) {
  float tmp1 = cornerRadius - borderSizes.y;
  vec2 xIntersection = vec2(tmp1, tmp1 / aspectRatio);
  float tmp2 = cornerRadius - borderSizes.x;
  vec2 yIntersection = vec2(tmp2 * aspectRatio, tmp2);
  return min(xIntersection, yIntersection);
}
vec4 pfetch(int c) {
  return texelFetch(texture0, ivec2(c, vPanelId), 0);
}
void main() {
  vec4 uBorderSize = pfetch(0);
  vec4 uBackgroundColor = pfetch(1);
  vec4 uBorderColor = pfetch(2);
  vec4 uBorderRadius = pfetch(3);
  vec4 uDD = pfetch(4);
  vec2 uDimensions = uDD.xy;
  float uDepthOffset = uDD.z;
  mat4 uClipping = mat4(pfetch(5), pfetch(6), pfetch(7), pfetch(8));

  vec4 plane;
  float distanceToPlane;
  float planeDistanceGradient;
  float clipOpacity = 1.0;
  for (int i = 0; i < 4; i++) {
    plane = uClipping[i];
    distanceToPlane = dot(vWorldPos, plane.xyz) + plane.w;
    planeDistanceGradient = fwidth(distanceToPlane) * 0.5;
    clipOpacity *= smoothstep(-planeDistanceGradient, planeDistanceGradient, distanceToPlane);
    if (clipOpacity < 0.01) {
      discard;
    }
  }
  vec2 dimensions = max(uDimensions, vec2(0.0001));
  float aspectRatio = dimensions.x / dimensions.y;
  vec4 borderSize = uBorderSize / dimensions.yyyy;
  vec2 uvFlipped = vec2(fragUv.x, 1.0 - fragUv.y);
  vec4 vOutsideDistance = vec4(
    uvFlipped.y,
    (1.0 - uvFlipped.x) * aspectRatio,
    1.0 - uvFlipped.y,
    uvFlipped.x * aspectRatio
  );
  vec4 vBorderDistance = vOutsideDistance - borderSize;
  vec2 distanceValues = vec2(min4(vOutsideDistance), min4(vBorderDistance));
  vec4 negateBorderDistance = vec4(1.0) - vBorderDistance;
  float maxWeight = max4(negateBorderDistance);
  vec4 borderWeight = step(maxWeight, negateBorderDistance);
  vec4 insideBorder = vec4(0.0);
  vec2 cornerPos;
  float cornerRadius;
  vec2 cornerBorderSizes;
  if (all(lessThan(vOutsideDistance.wx, uBorderRadius.xx))) {
    cornerPos = vOutsideDistance.wx;
    cornerRadius = uBorderRadius.x;
    cornerBorderSizes = borderSize.wx;
    distanceValues = radiusDistance(cornerRadius, cornerPos, vBorderDistance.wx, cornerBorderSizes);
    vec2 lineIntersection = calculateCornerIntersection(cornerRadius, cornerBorderSizes, aspectRatio);
    insideBorder.wx = max(vec2(0.0), lineIntersection - vBorderDistance.wx);
  } else if (all(lessThan(vOutsideDistance.yx, uBorderRadius.yy))) {
    cornerPos = vOutsideDistance.yx;
    cornerRadius = uBorderRadius.y;
    cornerBorderSizes = borderSize.yx;
    distanceValues = radiusDistance(cornerRadius, cornerPos, vBorderDistance.yx, cornerBorderSizes);
    vec2 lineIntersection = calculateCornerIntersection(cornerRadius, cornerBorderSizes, aspectRatio);
    insideBorder.yx = max(vec2(0.0), lineIntersection - vBorderDistance.yx);
  } else if (all(lessThan(vOutsideDistance.yz, uBorderRadius.zz))) {
    cornerPos = vOutsideDistance.yz;
    cornerRadius = uBorderRadius.z;
    cornerBorderSizes = borderSize.yz;
    distanceValues = radiusDistance(cornerRadius, cornerPos, vBorderDistance.yz, cornerBorderSizes);
    vec2 lineIntersection = calculateCornerIntersection(cornerRadius, cornerBorderSizes, aspectRatio);
    insideBorder.yz = max(vec2(0.0), lineIntersection - vBorderDistance.yz);
  } else if (all(lessThan(vOutsideDistance.zw, uBorderRadius.ww))) {
    cornerPos = vOutsideDistance.zw;
    cornerRadius = uBorderRadius.w;
    cornerBorderSizes = borderSize.zw;
    distanceValues = radiusDistance(cornerRadius, cornerPos, vBorderDistance.zw, cornerBorderSizes);
    vec2 lineIntersection = calculateCornerIntersection(cornerRadius, cornerBorderSizes, aspectRatio);
    insideBorder.zw = max(vec2(0.0), lineIntersection - vBorderDistance.zw);
  }
  float insideBorderSum = dot(insideBorder, vec4(1.0));
  if (insideBorderSum > 0.0) {
    borderWeight = insideBorder / insideBorderSum;
  }
  vec2 distanceGradient = fwidth(distanceValues);
  float outer = smoothstep(-distanceGradient.x, distanceGradient.x, distanceValues.x);
  float inner = smoothstep(-distanceGradient.y, distanceGradient.y, distanceValues.y);
  float transition = 1.0 - step(0.1, outer - inner) * (1.0 - inner);
  float fullBackgroundOpacity = uBackgroundColor.a;
  float fullBorderOpacity = min(1.0, uBorderColor.a + fullBackgroundOpacity);
  float outOpacity = clipOpacity * outer * mix(fullBorderOpacity, fullBackgroundOpacity, transition);
  if (outOpacity < 0.01) {
    discard;
  }
  vec3 mainColor = uBackgroundColor.rgb;
  float borderMix = uBorderColor.a / max(fullBorderOpacity, 0.001);
  vec3 rgb = mix(mix(mainColor, uBorderColor.rgb, borderMix), mainColor, transition);
  gl_FragDepth = max(0.0, gl_FragCoord.z - uDepthOffset);
  finalColor = vec4(rgb, outOpacity);
}
`;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
