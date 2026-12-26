/**
 * An OpenXR overlay session (`XR_EXTX_overlay`): PetPlay's transparent stereo layer over whatever
 * scene application the runtime shows, plus the head and controller state the runtime tracks.
 * The OpenXR counterpart of `openVrProjectionOverlays.ts` + `directOpenVrInputSource.ts`; see
 * `markdown/openxr/README.md`. Linux only for now: it binds the renderer's EGL context.
 *
 * Every call but `waitFrame` must run on the thread where that GL context is current.
 */
import * as THREE from "three";
import * as XR from "../submodules/openxr-ts-bindings-deno/mod.ts";
import { activeOpenXrRuntime } from "./openXrRuntimeManifest.ts";

const { check, createStructArrayBuffer, createStructBuffer, pointerOf, XrResult } = XR;

export type EglBinding = {
  getProcAddress: Deno.PointerValue;
  display: Deno.PointerValue;
  config: Deno.PointerValue;
  context: Deno.PointerValue;
};

export type OpenXrHandInput = {
  /** Column-major pose of the pointing ray (the OpenXR aim pose), -Z forward. */
  aim: number[];
  trigger: number;
  squeeze: number;
  stick: [number, number];
  rightClick: boolean;
  middleClick: boolean;
  jump: boolean;
  spaceDrag: boolean;
};
export type OpenXrInput = {
  head: number[];
  hands: { left: OpenXrHandInput | null; right: OpenXrHandInput | null };
};

export type OpenXrEye = {
  pose: XR.XrPosef;
  fov: XR.XrFovf;
  viewMatrix: Float32Array;
  projectionMatrix: Float32Array;
};
export type OpenXrFrame = { displayTime: bigint; periodMs: number; shouldRender: boolean };

const HANDS = ["left", "right"] as const;
type Hand = typeof HANDS[number];

const GL_TEXTURE_2D = 0x0DE1;
/** Eye textures hold sRGB-encoded colour, so the sRGB format makes the compositor decode them. */
const SWAPCHAIN_FORMATS = [0x8C43n /* SRGB8_ALPHA8 */, 0x8058n /* RGBA8 */];
const STEREO = XR.XrViewConfigurationType.XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
const IDENTITY_POSE: XR.XrPosef = {
  orientation: { x: 0, y: 0, z: 0, w: 1 },
  position: { x: 0, y: 0, z: 0 },
};
const NEAR = 0.05;
const FAR = 100;

/** Column-major GL projection from the four signed half angles of an `XrFovf`. */
export function projectionFromFov(fov: XR.XrFovf, near = NEAR, far = FAR): Float32Array {
  const left = Math.tan(fov.angleLeft), right = Math.tan(fov.angleRight);
  const down = Math.tan(fov.angleDown), up = Math.tan(fov.angleUp);
  const out = new Float32Array(16);
  out[0] = 2 / (right - left);
  out[5] = 2 / (up - down);
  out[8] = (right + left) / (right - left);
  out[9] = (up + down) / (up - down);
  out[10] = -(far + near) / (far - near);
  out[11] = -1;
  out[14] = -(2 * far * near) / (far - near);
  return out;
}

const position = new THREE.Vector3();
const orientation = new THREE.Quaternion();
const unitScale = new THREE.Vector3(1, 1, 1);
export function matrixFromPose(pose: XR.XrPosef): THREE.Matrix4 {
  const { position: p, orientation: q } = pose;
  return new THREE.Matrix4().compose(
    position.set(p.x, p.y, p.z),
    orientation.set(q.x, q.y, q.z, q.w),
    unitScale,
  );
}

type ActionName =
  | "aim"
  | "haptic"
  | "trigger"
  | "squeeze"
  | "stick"
  | "right_click"
  | "middle_click"
  | "jump"
  | "space_drag";
const T = XR.XrActionType;
const ACTIONS: Record<ActionName, [XR.XrActionType, string]> = {
  aim: [T.XR_ACTION_TYPE_POSE_INPUT, "Pointer"],
  haptic: [T.XR_ACTION_TYPE_VIBRATION_OUTPUT, "Vibration"],
  trigger: [T.XR_ACTION_TYPE_FLOAT_INPUT, "Click"],
  squeeze: [T.XR_ACTION_TYPE_FLOAT_INPUT, "Grab"],
  stick: [T.XR_ACTION_TYPE_VECTOR2F_INPUT, "Scroll"],
  right_click: [T.XR_ACTION_TYPE_BOOLEAN_INPUT, "Right click modifier"],
  middle_click: [T.XR_ACTION_TYPE_BOOLEAN_INPUT, "Middle click modifier"],
  jump: [T.XR_ACTION_TYPE_BOOLEAN_INPUT, "Jump"],
  space_drag: [T.XR_ACTION_TYPE_BOOLEAN_INPUT, "Drag the playspace"],
};

/** The same controls as `resources/bindings_*.json`; `{hand}` means both hands. */
const BINDINGS: Record<string, [ActionName, string][]> = {
  "/interaction_profiles/khr/simple_controller": [
    ["aim", "{hand}/input/aim/pose"],
    ["haptic", "{hand}/output/haptic"],
    ["trigger", "{hand}/input/select/click"],
    ["squeeze", "{hand}/input/menu/click"],
  ],
  "/interaction_profiles/oculus/touch_controller": [
    ["aim", "{hand}/input/aim/pose"],
    ["haptic", "{hand}/output/haptic"],
    ["trigger", "{hand}/input/trigger/value"],
    ["squeeze", "{hand}/input/squeeze/value"],
    ["stick", "{hand}/input/thumbstick"],
    ["right_click", "/user/hand/left/input/x/touch"],
    ["middle_click", "/user/hand/left/input/y/touch"],
    ["right_click", "/user/hand/right/input/a/touch"],
    ["middle_click", "/user/hand/right/input/b/touch"],
    ["jump", "/user/hand/right/input/a/click"],
    ["space_drag", "/user/hand/left/input/thumbstick/click"],
  ],
  "/interaction_profiles/valve/index_controller": [
    ["aim", "{hand}/input/aim/pose"],
    ["haptic", "{hand}/output/haptic"],
    ["trigger", "{hand}/input/trigger/value"],
    ["squeeze", "{hand}/input/squeeze/force"],
    ["stick", "{hand}/input/thumbstick"],
    ["right_click", "{hand}/input/a/touch"],
    ["middle_click", "{hand}/input/b/touch"],
    ["jump", "/user/hand/right/input/a/click"],
    ["space_drag", "/user/hand/left/input/thumbstick/click"],
  ],
};

let loader: XR.OpenXRLoader<typeof XR.commandDefinitions> | null = null;

/**
 * The system's OpenXR loader, or without one (it is its own package, and on NixOS outside the
 * library path) the active runtime itself, which the loader would only have forwarded to.
 */
function openLoader(): XR.OpenXRLoader<typeof XR.commandDefinitions> {
  try {
    return new XR.OpenXRLoader(XR.commandDefinitions);
  } catch (loaderError) {
    const runtime = activeOpenXrRuntime();
    if (!runtime) {
      throw new Error(
        `no OpenXR loader and no active OpenXR runtime found; install libopenxr_loader.so.1 or start WiVRn (${loaderError})`,
      );
    }
    try {
      const direct = new XR.OpenXRLoader(XR.commandDefinitions, runtime.library, { runtime: true });
      console.log(`[openxr] no OpenXR loader installed; using ${runtime.library} directly`);
      return direct;
    } catch (runtimeError) {
      throw new Error(
        `OpenXR could not be loaded, neither its loader (${loaderError}) nor the runtime ${runtime.library} (${runtimeError})`,
      );
    }
  }
}

class Swapchain {
  readonly handle: XR.XrSwapchain;
  private readonly textures: number[];
  private readonly index = new Uint32Array(1);
  private readonly acquireInfo = createStructBuffer(XR.XrSwapchainImageAcquireInfoLayout);
  private readonly waitInfo = createStructBuffer(XR.XrSwapchainImageWaitInfoLayout, {
    timeout: XR.XR_INFINITE_DURATION,
  });
  private readonly releaseInfo = createStructBuffer(XR.XrSwapchainImageReleaseInfoLayout);

  constructor(
    private readonly api: XR.OpenXRApi,
    session: XR.XrSession,
    format: bigint,
    readonly size: number,
  ) {
    const usage = XR.XrSwapchainUsageFlagBits;
    const [info, out] = createStructBuffer(XR.XrSwapchainCreateInfoLayout, {
      usageFlags: usage.XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT |
        usage.XR_SWAPCHAIN_USAGE_SAMPLED_BIT | usage.XR_SWAPCHAIN_USAGE_TRANSFER_DST_BIT,
      format,
      sampleCount: 1,
      width: size,
      height: size,
      faceCount: 1,
      arraySize: 1,
      mipCount: 1,
    }).withOutput<XR.XrSwapchain>();
    check(api.xrCreateSwapchain(session, info.pointer, out.pointer));
    this.handle = out.read();
    const count = new Uint32Array(1);
    check(api.xrEnumerateSwapchainImages(this.handle, 0, pointerOf(count), null));
    const images = createStructArrayBuffer(XR.XrSwapchainImageOpenGLKHRLayout, count[0]!);
    const base = Deno.UnsafePointer.create<XR.XrSwapchainImageBaseHeader>(
      Deno.UnsafePointer.value(images.pointer),
    );
    check(api.xrEnumerateSwapchainImages(this.handle, count[0]!, pointerOf(count), base));
    this.textures = images.read().map((image) => image.image);
  }

  /** Hands the next image's GL texture to `write`, then gives the image back to the runtime. */
  update(write: (texture: number) => void): void {
    check(this.api.xrAcquireSwapchainImage(
      this.handle,
      this.acquireInfo.pointer,
      pointerOf(this.index),
    ));
    check(this.api.xrWaitSwapchainImage(this.handle, this.waitInfo.pointer));
    try {
      write(this.textures[this.index[0]!]!);
    } finally {
      check(this.api.xrReleaseSwapchainImage(this.handle, this.releaseInfo.pointer));
    }
  }

  destroy(): void {
    this.api.xrDestroySwapchain(this.handle);
  }
}

/** The head at `at` (epoch ms) in the reference space; velocities in m/s and rad/s. */
export type OpenXrHeadNow = {
  at: number;
  /** Column-major 4×4. */
  pose: number[];
  velocity: [number, number, number];
  angularVelocity: [number, number, number];
};

let clock:
  | Deno.DynamicLibrary<{ clock_gettime: { parameters: ["i32", "buffer"]; result: "i32" } }>
  | null = null;

export class OpenXrOverlaySession {
  readonly runtimeName: string;
  /** The runtime's recommended pixels per eye. */
  readonly recommended: { width: number; height: number };
  readonly referenceSpace: string;
  readonly blendMode: string;
  state = "IDLE";
  running = false;
  /** The runtime ended the session or is going away: destroy it and create another. */
  lost = false;
  /** Whether a scene application is showing underneath; null until the runtime says. */
  sceneVisible: boolean | null = null;

  private readonly space: XR.XrSpace;
  private readonly headSpace: XR.XrSpace;
  private readonly aimSpaces: Record<Hand, XR.XrSpace>;
  private readonly handPaths: Record<Hand, bigint>;
  private readonly actionSet: XR.XrActionSet;
  private readonly actions = {} as Record<ActionName, XR.XrAction>;
  private readonly environmentBlendMode: XR.XrEnvironmentBlendMode;
  private readonly format: bigint;
  private readonly copyImage: Deno.UnsafeFnPointer<typeof COPY_IMAGE>;
  private eyes: [Swapchain, Swapchain] | null = null;

  private readonly event = createStructBuffer(XR.XrEventDataBufferLayout);
  private readonly frameWait = createStructBuffer(XR.XrFrameWaitInfoLayout);
  private readonly frameState = createStructBuffer(XR.XrFrameStateLayout);
  private readonly frameBegin = createStructBuffer(XR.XrFrameBeginInfoLayout);
  private readonly location = createStructBuffer(XR.XrSpaceLocationLayout);
  private readonly headVelocity = createStructBuffer(XR.XrSpaceVelocityLayout);
  private readonly headLocation = createStructBuffer(XR.XrSpaceLocationLayout, {
    next: this.headVelocity.pointer,
  });
  /** `struct timespec`: seconds, nanoseconds. */
  private readonly timespec = new BigInt64Array(2);
  private readonly xrTime = new BigInt64Array(1);
  private readonly views = createStructArrayBuffer(XR.XrViewLayout, 2);
  private readonly viewState = createStructBuffer(XR.XrViewStateLayout);
  private readonly count = new Uint32Array(1);

  /** Throws while no runtime is active, no headset is connected or overlays are unsupported. */
  static create(egl: EglBinding, applicationName = "PetPlay"): OpenXrOverlaySession {
    loader ??= openLoader();
    const global = new XR.OpenXRApi(loader);
    const extensions: string[] = [
      XR.XR_KHR_OPENGL_ENABLE_EXTENSION_NAME,
      XR.XR_MNDX_EGL_ENABLE_EXTENSION_NAME,
      XR.XR_EXTX_OVERLAY_EXTENSION_NAME,
    ];
    const count = new Uint32Array(1);
    check(global.xrEnumerateInstanceExtensionProperties(null, 0, pointerOf(count), null));
    const properties = createStructArrayBuffer(XR.XrExtensionPropertiesLayout, count[0]!);
    check(global.xrEnumerateInstanceExtensionProperties(
      null,
      count[0]!,
      pointerOf(count),
      properties.pointer,
    ));
    const available = new Set(
      properties.read().map((property) => XR.decodeCString(property.extensionName)),
    );
    const missing = extensions.filter((name) => !available.has(name));
    // Optional: only `locateHeadNow` needs it.
    const timespec = XR.XR_KHR_CONVERT_TIMESPEC_TIME_EXTENSION_NAME;
    if (available.has(timespec)) extensions.push(timespec);
    if (missing.length) {
      throw new Error(`the active OpenXR runtime lacks ${missing.join(", ")}`);
    }
    const names = new XR.CStringArray(extensions);
    const [info, out] = createStructBuffer(XR.XrInstanceCreateInfoLayout, {
      applicationInfo: {
        applicationName: XR.fixedCString(applicationName, XR.XR_MAX_APPLICATION_NAME_SIZE),
        applicationVersion: 1,
        engineName: XR.fixedCString("PetPlay", XR.XR_MAX_ENGINE_NAME_SIZE),
        engineVersion: 1,
        apiVersion: XR.makeVersion(1, 0, 0),
      },
      enabledExtensionCount: extensions.length,
      enabledExtensionNames: names.pointer,
    }).withOutput<XR.XrInstance>();
    check(global.xrCreateInstance(info.pointer, out.pointer));
    const instance = out.read();
    const api = global.forInstance(instance);
    try {
      return new OpenXrOverlaySession(api, instance, egl, available.has(timespec));
    } catch (error) {
      api.xrDestroyInstance(instance);
      throw error;
    }
  }

  private readonly session: XR.XrSession;

  private constructor(
    private readonly api: XR.OpenXRApi,
    private readonly instance: XR.XrInstance,
    egl: EglBinding,
    private readonly convertsTime: boolean,
  ) {
    const count = this.count;
    const runtime = createStructBuffer(XR.XrInstancePropertiesLayout);
    check(api.xrGetInstanceProperties(instance, runtime.pointer));
    this.runtimeName = XR.decodeCString(runtime.read().runtimeName);

    const systemInfo = createStructBuffer(XR.XrSystemGetInfoLayout, {
      formFactor: XR.XrFormFactor.XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY,
    });
    const system = new BigUint64Array(1);
    check(api.xrGetSystem(instance, systemInfo.pointer, pointerOf(system)));
    const systemId = system[0]!;

    const sizes = createStructArrayBuffer(XR.XrViewConfigurationViewLayout, 2);
    check(api.xrEnumerateViewConfigurationViews(
      instance,
      systemId,
      STEREO,
      2,
      pointerOf(count),
      sizes.pointer,
    ));
    const [view] = sizes.read();
    this.recommended = {
      width: view!.recommendedImageRectWidth,
      height: view!.recommendedImageRectHeight,
    };

    // Alone in the headset, alpha blending shows the room behind PetPlay (passthrough); under a
    // game the compositor follows the game's own opaque mode.
    check(api.xrEnumerateEnvironmentBlendModes(
      instance,
      systemId,
      STEREO,
      0,
      pointerOf(count),
      null,
    ));
    const modes = new Int32Array(count[0]!);
    check(api.xrEnumerateEnvironmentBlendModes(
      instance,
      systemId,
      STEREO,
      modes.length,
      pointerOf(count),
      pointerOf(modes),
    ));
    const Blend = XR.XrEnvironmentBlendMode;
    this.environmentBlendMode = modes.includes(Blend.XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND)
      ? Blend.XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND
      : modes[0]! as XR.XrEnvironmentBlendMode;
    this.blendMode = XR.enumName(Blend, this.environmentBlendMode);

    const eglGetProcAddress = new Deno.UnsafeFnPointer(
      egl.getProcAddress as Deno.PointerObject<typeof GET_PROC_ADDRESS>,
      GET_PROC_ADDRESS,
    );
    const copyImage = eglGetProcAddress.call(XR.cString("glCopyImageSubData"));
    if (!copyImage) throw new Error("this OpenGL driver has no glCopyImageSubData");
    this.copyImage = new Deno.UnsafeFnPointer(
      copyImage as Deno.PointerObject<typeof COPY_IMAGE>,
      COPY_IMAGE,
    );

    // The specification requires this call before xrCreateSession.
    const requirements = createStructBuffer(XR.XrGraphicsRequirementsOpenGLKHRLayout);
    check(api.xrGetOpenGLGraphicsRequirementsKHR(instance, systemId, requirements.pointer));
    const overlay = createStructBuffer(XR.XrSessionCreateInfoOverlayEXTXLayout, {
      sessionLayersPlacement: 1,
    });
    const binding = createStructBuffer(XR.XrGraphicsBindingEGLMNDXLayout, {
      next: overlay.pointer,
      ...egl,
    } as Partial<XR.XrGraphicsBindingEGLMNDX>);
    const [sessionInfo, sessionOut] = createStructBuffer(XR.XrSessionCreateInfoLayout, {
      next: binding.pointer,
      systemId,
    }).withOutput<XR.XrSession>();
    check(api.xrCreateSession(instance, sessionInfo.pointer, sessionOut.pointer));
    this.session = sessionOut.read();

    // STAGE is floor level like OpenVR's Standing universe, which PetPlay's layouts assume.
    check(api.xrEnumerateReferenceSpaces(this.session, 0, pointerOf(count), null));
    const spaces = new Int32Array(count[0]!);
    check(api.xrEnumerateReferenceSpaces(
      this.session,
      spaces.length,
      pointerOf(count),
      pointerOf(spaces),
    ));
    const Space = XR.XrReferenceSpaceType;
    const spaceType = spaces.includes(Space.XR_REFERENCE_SPACE_TYPE_STAGE)
      ? Space.XR_REFERENCE_SPACE_TYPE_STAGE
      : Space.XR_REFERENCE_SPACE_TYPE_LOCAL;
    this.referenceSpace = XR.enumName(Space, spaceType);
    this.space = this.createReferenceSpace(spaceType);
    this.headSpace = this.createReferenceSpace(Space.XR_REFERENCE_SPACE_TYPE_VIEW);

    check(api.xrEnumerateSwapchainFormats(this.session, 0, pointerOf(count), null));
    const formats = new BigInt64Array(count[0]!);
    check(api.xrEnumerateSwapchainFormats(
      this.session,
      formats.length,
      pointerOf(count),
      pointerOf(formats),
    ));
    const format = SWAPCHAIN_FORMATS.find((candidate) => formats.includes(candidate));
    if (format === undefined) throw new Error("the runtime offers no RGBA8 swapchain format");
    this.format = format;

    this.handPaths = {
      left: this.path("/user/hand/left"),
      right: this.path("/user/hand/right"),
    };
    this.actionSet = this.createActions();
    this.aimSpaces = { left: this.createAimSpace("left"), right: this.createAimSpace("right") };
  }

  private path(text: string): bigint {
    const out = new BigUint64Array(1);
    check(this.api.xrStringToPath(this.instance, pointerOf(XR.cString(text)), pointerOf(out)));
    return out[0]!;
  }

  private createReferenceSpace(referenceSpaceType: XR.XrReferenceSpaceType): XR.XrSpace {
    const [info, out] = createStructBuffer(XR.XrReferenceSpaceCreateInfoLayout, {
      referenceSpaceType,
      poseInReferenceSpace: IDENTITY_POSE,
    }).withOutput<XR.XrSpace>();
    check(this.api.xrCreateReferenceSpace(this.session, info.pointer, out.pointer));
    return out.read();
  }

  private createAimSpace(hand: Hand): XR.XrSpace {
    const [info, out] = createStructBuffer(XR.XrActionSpaceCreateInfoLayout, {
      action: this.actions.aim,
      subactionPath: this.handPaths[hand],
      poseInActionSpace: IDENTITY_POSE,
    }).withOutput<XR.XrSpace>();
    check(this.api.xrCreateActionSpace(this.session, info.pointer, out.pointer));
    return out.read();
  }

  private createActions(): XR.XrActionSet {
    const { api, instance } = this;
    const [setInfo, setOut] = createStructBuffer(XR.XrActionSetCreateInfoLayout, {
      actionSetName: XR.fixedCString("petplay", XR.XR_MAX_ACTION_SET_NAME_SIZE),
      localizedActionSetName: XR.fixedCString("PetPlay", XR.XR_MAX_LOCALIZED_ACTION_SET_NAME_SIZE),
      priority: 0,
    }).withOutput<XR.XrActionSet>();
    check(api.xrCreateActionSet(instance, setInfo.pointer, setOut.pointer));
    const actionSet = setOut.read();
    const subactions = new BigUint64Array([this.handPaths.left, this.handPaths.right]);
    for (const [name, [actionType, label]] of Object.entries(ACTIONS)) {
      const [info, out] = createStructBuffer(XR.XrActionCreateInfoLayout, {
        actionName: XR.fixedCString(name, XR.XR_MAX_ACTION_NAME_SIZE),
        actionType,
        countSubactionPaths: subactions.length,
        subactionPaths: pointerOf(subactions),
        localizedActionName: XR.fixedCString(label, XR.XR_MAX_LOCALIZED_ACTION_NAME_SIZE),
      }).withOutput<XR.XrAction>();
      check(api.xrCreateAction(actionSet, info.pointer, out.pointer));
      this.actions[name as ActionName] = out.read();
    }
    for (const [profile, bindings] of Object.entries(BINDINGS)) {
      const expanded = bindings.flatMap(([action, path]) =>
        path.startsWith("{hand}")
          ? HANDS.map((hand) => [action, path.replace("{hand}", `/user/hand/${hand}`)] as const)
          : [[action, path] as const]
      );
      const suggested = createStructArrayBuffer(
        XR.XrActionSuggestedBindingLayout,
        expanded.length,
        (index) => ({
          action: this.actions[expanded[index]![0]],
          binding: this.path(expanded[index]![1]),
        }),
      );
      const info = createStructBuffer(XR.XrInteractionProfileSuggestedBindingLayout, {
        interactionProfile: this.path(profile),
        countSuggestedBindings: expanded.length,
        suggestedBindings: suggested.pointer,
      });
      check(api.xrSuggestInteractionProfileBindings(instance, info.pointer));
    }
    const sets = new BigUint64Array([Deno.UnsafePointer.value(actionSet)]);
    const attach = createStructBuffer(XR.XrSessionActionSetsAttachInfoLayout, {
      countActionSets: 1,
      actionSets: pointerOf(sets),
    });
    check(api.xrAttachSessionActionSets(this.session, attach.pointer));
    return actionSet;
  }

  /** Follows the session's lifecycle; returns the states and visibility changes it saw. */
  pollEvents(): string[] {
    const seen: string[] = [];
    const Type = XR.XrStructureType;
    const State = XR.XrSessionState;
    for (;;) {
      this.event.reset();
      const poll = this.api.xrPollEvent(this.instance, this.event.pointer);
      if (poll.code === XrResult.XR_EVENT_UNAVAILABLE) return seen;
      check(poll);
      const { type } = this.event.read();
      if (type === Type.XR_TYPE_EVENT_DATA_INSTANCE_LOSS_PENDING) {
        this.lost = true;
        seen.push("instance loss pending");
      } else if (type === Type.XR_TYPE_EVENT_DATA_MAIN_SESSION_VISIBILITY_CHANGED_EXTX) {
        const { visible } = XR.XrEventDataMainSessionVisibilityChangedEXTXLayout.read(
          this.event.view,
        );
        this.sceneVisible = Boolean(visible);
        seen.push(`scene application ${visible ? "visible" : "hidden"}`);
      } else if (type === Type.XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED) {
        const { state } = XR.XrEventDataSessionStateChangedLayout.read(this.event.view);
        this.state = XR.enumName(State, state).replace("XR_SESSION_STATE_", "");
        seen.push(this.state);
        if (state === State.XR_SESSION_STATE_READY) {
          const begin = createStructBuffer(XR.XrSessionBeginInfoLayout, {
            primaryViewConfigurationType: STEREO,
          });
          check(this.api.xrBeginSession(this.session, begin.pointer));
          this.running = true;
        } else if (state === State.XR_SESSION_STATE_STOPPING) {
          this.running = false;
          check(this.api.xrEndSession(this.session));
        } else if (
          state === State.XR_SESSION_STATE_EXITING || state === State.XR_SESSION_STATE_LOSS_PENDING
        ) {
          this.running = false;
          this.lost = true;
        }
      }
    }
  }

  /** The runtime's frame pacing; waits off this thread so the actor keeps handling messages. */
  async waitFrame(): Promise<OpenXrFrame> {
    this.frameState.reset();
    check(
      await this.api.xrWaitFrameAsync(
        this.session,
        this.frameWait.pointer,
        this.frameState.pointer,
      ),
    );
    const state = this.frameState.read();
    return {
      displayTime: state.predictedDisplayTime,
      periodMs: Number(state.predictedDisplayPeriod) / 1e6,
      shouldRender: Boolean(state.shouldRender),
    };
  }

  beginFrame(): void {
    check(this.api.xrBeginFrame(this.session, this.frameBegin.pointer));
  }

  /** Both eyes at `displayTime`, or null while the headset is not tracked. */
  locateEyes(displayTime: bigint): [OpenXrEye, OpenXrEye] | null {
    const info = createStructBuffer(XR.XrViewLocateInfoLayout, {
      viewConfigurationType: STEREO,
      displayTime,
      space: this.space,
    });
    check(this.api.xrLocateViews(
      this.session,
      info.pointer,
      this.viewState.pointer,
      2,
      pointerOf(this.count),
      this.views.pointer,
    ));
    const Flags = XR.XrViewStateFlagBits;
    const needed = Flags.XR_VIEW_STATE_ORIENTATION_VALID_BIT | Flags.XR_VIEW_STATE_POSITION_VALID_BIT;
    if ((this.viewState.read().viewStateFlags & needed) !== needed) return null;
    return this.views.read().map(({ pose, fov }) => ({
      pose,
      fov,
      viewMatrix: new Float32Array(matrixFromPose(pose).invert().elements),
      projectionMatrix: projectionFromFov(fov),
    })) as [OpenXrEye, OpenXrEye];
  }

  private locate(space: XR.XrSpace, time: bigint): THREE.Matrix4 | null {
    this.location.reset();
    check(this.api.xrLocateSpace(space, this.space, time, this.location.pointer));
    const { locationFlags, pose } = this.location.read();
    const Flags = XR.XrSpaceLocationFlagBits;
    const needed = Flags.XR_SPACE_LOCATION_ORIENTATION_VALID_BIT |
      Flags.XR_SPACE_LOCATION_POSITION_VALID_BIT;
    return (locationFlags & needed) === needed ? matrixFromPose(pose) : null;
  }

  /**
   * The head as it is now, not predicted for display, with its velocities: what OpenVR's
   * `GetDeviceToAbsoluteTrackingPose` gives for 0 seconds. Null while it is not tracked, or where
   * the runtime cannot convert the system clock.
   */
  locateHeadNow(): OpenXrHeadNow | null {
    if (!this.convertsTime) return null;
    clock ??= Deno.dlopen("libc.so.6", {
      clock_gettime: { parameters: ["i32", "buffer"], result: "i32" },
    });
    const CLOCK_MONOTONIC = 1;
    if (clock.symbols.clock_gettime(CLOCK_MONOTONIC, this.timespec) !== 0) return null;
    const at = performance.timeOrigin + performance.now();
    check(this.api.xrConvertTimespecTimeToTimeKHR(
      this.instance,
      pointerOf(this.timespec) as unknown as Deno.PointerValue<XR.timespec>,
      pointerOf(this.xrTime),
    ));
    check(this.api.xrLocateSpace(
      this.headSpace, this.space, this.xrTime[0]!, this.headLocation.pointer,
    ));
    const { locationFlags, pose } = this.headLocation.read();
    const Located = XR.XrSpaceLocationFlagBits;
    const needed = Located.XR_SPACE_LOCATION_ORIENTATION_VALID_BIT |
      Located.XR_SPACE_LOCATION_POSITION_VALID_BIT;
    if ((locationFlags & needed) !== needed) return null;
    const { velocityFlags, linearVelocity, angularVelocity } = this.headVelocity.read();
    const Moving = XR.XrSpaceVelocityFlagBits;
    const vector = (valid: bigint, { x, y, z }: XR.XrVector3f): [number, number, number] =>
      (velocityFlags & valid) !== 0n ? [x, y, z] : [0, 0, 0];
    return {
      at,
      pose: matrixFromPose(pose).toArray(),
      velocity: vector(Moving.XR_SPACE_VELOCITY_LINEAR_VALID_BIT, linearVelocity),
      angularVelocity: vector(Moving.XR_SPACE_VELOCITY_ANGULAR_VALID_BIT, angularVelocity),
    };
  }

  private actionInfo(action: ActionName, hand: Hand) {
    return createStructBuffer(XR.XrActionStateGetInfoLayout, {
      action: this.actions[action],
      subactionPath: this.handPaths[hand],
    });
  }

  private readFloat(action: ActionName, hand: Hand): number {
    const info = this.actionInfo(action, hand);
    const out = createStructBuffer(XR.XrActionStateFloatLayout);
    check(this.api.xrGetActionStateFloat(this.session, info.pointer, out.pointer));
    const state = out.read();
    return state.isActive ? state.currentState : 0;
  }

  private readBoolean(action: ActionName, hand: Hand): boolean {
    const info = this.actionInfo(action, hand);
    const out = createStructBuffer(XR.XrActionStateBooleanLayout);
    check(this.api.xrGetActionStateBoolean(this.session, info.pointer, out.pointer));
    const state = out.read();
    return Boolean(state.isActive && state.currentState);
  }

  private readStick(hand: Hand): [number, number] {
    const info = this.actionInfo("stick", hand);
    const out = createStructBuffer(XR.XrActionStateVector2fLayout);
    check(this.api.xrGetActionStateVector2f(this.session, info.pointer, out.pointer));
    const state = out.read();
    return state.isActive ? [state.currentState.x, state.currentState.y] : [0, 0];
  }

  /** Head and controllers predicted for `displayTime`; null while the head is not tracked. */
  readInput(displayTime: bigint): OpenXrInput | null {
    const active = createStructBuffer(XR.XrActiveActionSetLayout, {
      actionSet: this.actionSet,
      subactionPath: 0n,
    });
    const sync = createStructBuffer(XR.XrActionsSyncInfoLayout, {
      countActiveActionSets: 1,
      activeActionSets: active.pointer,
    });
    // XR_SESSION_NOT_FOCUSED is a success code: the actions then read as inactive.
    check(this.api.xrSyncActions(this.session, sync.pointer));
    const head = this.locate(this.headSpace, displayTime);
    if (!head) return null;
    const readHand = (hand: Hand): OpenXrHandInput | null => {
      const aim = this.locate(this.aimSpaces[hand], displayTime);
      return aim && {
        aim: aim.toArray(),
        trigger: this.readFloat("trigger", hand),
        squeeze: this.readFloat("squeeze", hand),
        stick: this.readStick(hand),
        rightClick: this.readBoolean("right_click", hand),
        middleClick: this.readBoolean("middle_click", hand),
        jump: this.readBoolean("jump", hand),
        spaceDrag: this.readBoolean("space_drag", hand),
      };
    };
    return { head: head.toArray(), hands: { left: readHand("left"), right: readHand("right") } };
  }

  vibrate(hand: Hand, pulse: { durationS: number; frequency: number; amplitude: number }): void {
    if (!this.running) return;
    const info = createStructBuffer(XR.XrHapticActionInfoLayout, {
      action: this.actions.haptic,
      subactionPath: this.handPaths[hand],
    });
    const vibration = createStructBuffer(XR.XrHapticVibrationLayout, {
      duration: BigInt(Math.round(pulse.durationS * 1e9)),
      frequency: pulse.frequency,
      amplitude: Math.min(1, Math.max(0, pulse.amplitude)),
    });
    const header = Deno.UnsafePointer.create<XR.XrHapticBaseHeader>(
      Deno.UnsafePointer.value(vibration.pointer),
    );
    check(this.api.xrApplyHapticFeedback(this.session, info.pointer, header));
  }

  /**
   * Ends the frame. With `textures` (square, premultiplied, bottom-up, `size` pixels) it shows
   * them as the stereo layer for `eyes`; without, the frame has no PetPlay in it.
   */
  endFrame(
    displayTime: bigint,
    layer?: { eyes: [OpenXrEye, OpenXrEye]; textures: [number, number]; size: number } | null,
  ): void {
    // Referenced until xrEndFrame returns: the layer list only holds their addresses.
    let projection: { pointer: Deno.PointerObject } | null = null;
    let views: XR.StructBuffer<XR.XrCompositionLayerProjectionView[]> | null = null;
    if (layer) {
      const eyes = this.eyeSwapchains(layer.size);
      eyes.forEach((eye, index) =>
        eye.update((texture) =>
          this.copyImage.call(
            layer.textures[index]!,
            GL_TEXTURE_2D,
            0,
            0,
            0,
            0,
            texture,
            GL_TEXTURE_2D,
            0,
            0,
            0,
            0,
            layer.size,
            layer.size,
            1,
          )
        )
      );
      views = createStructArrayBuffer(
        XR.XrCompositionLayerProjectionViewLayout,
        2,
        (index) => ({
          pose: layer.eyes[index]!.pose,
          fov: layer.eyes[index]!.fov,
          subImage: {
            swapchain: eyes[index]!.handle,
            imageRect: {
              offset: { x: 0, y: 0 },
              extent: { width: layer.size, height: layer.size },
            },
            imageArrayIndex: 0,
          },
        }),
      );
      projection = createStructBuffer(XR.XrCompositionLayerProjectionLayout, {
        // Without the unpremultiplied flag, the runtime takes the alpha as premultiplied.
        layerFlags:
          XR.XrCompositionLayerFlagBits.XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT,
        space: this.space,
        viewCount: 2,
        views: views.pointer,
      });
    }
    const layers = new BigUint64Array(
      projection ? [Deno.UnsafePointer.value(projection.pointer)] : [],
    );
    const end = createStructBuffer(XR.XrFrameEndInfoLayout, {
      displayTime,
      environmentBlendMode: this.environmentBlendMode,
      layerCount: layers.length,
      layers: layers.length ? pointerOf(layers) : null,
    });
    check(this.api.xrEndFrame(this.session, end.pointer));
    void views;
  }

  private eyeSwapchains(size: number): [Swapchain, Swapchain] {
    if (this.eyes?.[0].size !== size) {
      this.eyes?.forEach((eye) => eye.destroy());
      this.eyes = null;
      const create = () => new Swapchain(this.api, this.session, this.format, size);
      this.eyes = [create(), create()];
    }
    return this.eyes!;
  }

  /** Asks the runtime to end the session; it answers with STOPPING, then EXITING. */
  requestExit(): void {
    if (this.running) check(this.api.xrRequestExitSession(this.session));
  }

  /** Releases everything. Errors are ignored: the runtime may already be gone. */
  destroy(): void {
    this.running = false;
    this.lost = true;
    this.eyes?.forEach((eye) => eye.destroy());
    this.eyes = null;
    this.api.xrDestroySession(this.session);
    this.api.xrDestroyInstance(this.instance);
  }
}

const GET_PROC_ADDRESS = { parameters: ["buffer"], result: "pointer" } as const;
const COPY_IMAGE = {
  parameters: [
    "u32",
    "u32",
    "i32",
    "i32",
    "i32",
    "i32",
    "u32",
    "u32",
    "i32",
    "i32",
    "i32",
    "i32",
    "i32",
    "i32",
    "i32",
  ],
  result: "void",
} as const;
