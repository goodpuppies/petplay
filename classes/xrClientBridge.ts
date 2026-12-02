/**
 * WebXR client → synthetic OpenVR devices. A browser headset streams its head pose, controller
 * poses and gamepad state; the synthetic driver holds them as the SteamVR HMD and controllers.
 *
 * WebXR `local-floor` and the driver's raw standing space are both right-handed, y-up,
 * −z-forward metres with the origin on the floor, so poses pass through unchanged.
 */
export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];
export type XrHand = "left" | "right";
export type XrPose = { position: Vec3; rotation: Quat; velocity?: Vec3; angularVelocity?: Vec3 };
/** The driver's SETCONTROLLERINPUT payload, minus `hand`. */
export type XrHandInput = {
  trigger: number;
  grip: number;
  joystick: [number, number];
  joystickClick: boolean;
  /** Menu button; Quest Browser never exposes it, so the viewer maps a chord onto it. */
  system?: boolean;
  a: boolean;
  b: boolean;
};
export type XrHandState = { pose?: XrPose; input?: XrHandInput };
export type XrFrameMessage = {
  version: 1;
  type: "xr-frame";
  sequence: number;
  /** The browser's XR frame time (ms, its own clock), for steady per-frame hand latching. */
  time?: number;
  head?: XrPose;
  left?: XrHandState;
  right?: XrHandState;
};
/** Hides the controller models while a 2D client points with them (Touch emulation only). */
export type XrModelMessage = { version: 1; type: "controller-models"; hidden: boolean };
/**
 * Text typed on the page for VRChat: onto this machine's clipboard, for the paste key of VRChat's
 * keyboard (OSC can't type into it), or into its chatbox (OSC `/chatbox/input`, 144 characters).
 */
export type XrTextMessage = {
  version: 1;
  type: "vrchat-text";
  text: string;
  to: "clipboard" | "chatbox";
};
/**
 * A key on the page while a PetPlay display has the keyboard (clicked or scrolled last): typed into
 * that display's desktop. `code` is `KeyboardEvent.code` (the physical key).
 */
export type XrKeyMessage = { version: 1; type: "desktop-key"; code: string; down: boolean };
/** M2 chooses a desktop right-click or free look, acknowledged by the bridge. */
export type XrDesktopM2Message = {
  version: 1; type: "desktop-m2"; request: number; hand: XrHand; down: boolean;
};
/** The driver's SETDISPLAYEYES payload: left-eye tangents (right eye mirrored), IPD, render size. */
export type XrEyesRequest = {
  fovTangents: [number, number, number, number];
  ipdMeters?: number;
  renderWidth?: number;
  renderHeight?: number;
};
/** Asks for other synthetic eyes, e.g. a 2D client's 16:9 view. */
export type XrEyesMessage = { version: 1; type: "display-eyes"; eyes: XrEyesRequest };
/** One eye as WebXR reports it: column-major projection and view-from-eye offset. */
export type XrViewMessage = {
  version: 1;
  type: "xr-views";
  views: { eye: XrHand; projection: number[]; position: Vec3; rotation: Quat }[];
  recommendedWidth?: number;
  recommendedHeight?: number;
};
/** Driver display-profile settings that would make the streamed eyes match this headset. */
export type SuggestedProfile = {
  fovTanLeft: number;
  fovTanRight: number;
  fovTanUp: number;
  fovTanDown: number;
  ipdMeters: number;
  renderWidth?: number;
  renderHeight?: number;
};

const finite = (value: unknown, limit: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit;
function vector<N extends number>(value: unknown, n: N, limit: number): number[] {
  if (!Array.isArray(value) || value.length !== n || !value.every((x) => finite(x, limit))) {
    throw Error("Invalid vector");
  }
  return value as number[];
}
function pose(value: unknown): XrPose {
  if (!value || typeof value !== "object") throw Error("Invalid pose");
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    if (!["position", "rotation", "velocity", "angularVelocity"].includes(key)) {
      throw Error(`Unknown pose field ${key}`);
    }
  }
  const rotation = vector(v.rotation, 4, 2) as Quat;
  const length = Math.hypot(...rotation);
  if (length < 0.5) throw Error("Invalid rotation");
  return {
    position: vector(v.position, 3, 100) as Vec3,
    rotation: rotation.map((x) => x / length) as Quat,
    ...(v.velocity === undefined ? {} : { velocity: vector(v.velocity, 3, 20) as Vec3 }),
    ...(v.angularVelocity === undefined
      ? {}
      : { angularVelocity: vector(v.angularVelocity, 3, 40) as Vec3 }),
  };
}
const unit = (value: unknown) => {
  if (!finite(value, 1) || value < 0) throw Error("Invalid axis");
  return value;
};
const flag = (value: unknown) => {
  if (typeof value !== "boolean") throw Error("Invalid button");
  return value;
};
function hand(value: unknown): XrHandState | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw Error("Invalid hand");
  const v = value as Record<string, unknown>;
  const out: XrHandState = {};
  if (v.pose !== undefined) out.pose = pose(v.pose);
  if (v.input !== undefined) {
    const i = v.input as Record<string, unknown>;
    if (!i || typeof i !== "object") throw Error("Invalid input");
    out.input = {
      trigger: unit(i.trigger),
      grip: unit(i.grip),
      joystick: vector(i.joystick, 2, 1) as [number, number],
      joystickClick: flag(i.joystickClick),
      ...(i.system === undefined ? {} : { system: flag(i.system) }),
      a: flag(i.a),
      b: flag(i.b),
    };
  }
  return out;
}

function positiveTime(value: unknown): number {
  if (!finite(value, 1e12) || value < 0) throw Error("Invalid time");
  return value;
}

/** Validates one browser packet. Unknown types and malformed numbers throw. */
export function parseXrMessage(
  value: unknown,
): XrFrameMessage | XrViewMessage | XrModelMessage | XrEyesMessage | XrTextMessage | XrKeyMessage | XrDesktopM2Message {
  if (!value || typeof value !== "object") throw Error("Invalid XR message");
  const m = value as Record<string, unknown>;
  if (m.version !== 1) throw Error("Unsupported XR message version");
  if (m.type === "xr-frame") {
    if (!Number.isSafeInteger(m.sequence) || (m.sequence as number) < 0) {
      throw Error("Invalid sequence");
    }
    return {
      version: 1,
      type: "xr-frame",
      sequence: m.sequence as number,
      ...(m.time === undefined ? {} : { time: positiveTime(m.time) }),
      head: m.head === undefined ? undefined : pose(m.head),
      left: hand(m.left),
      right: hand(m.right),
    };
  }
  if (m.type === "display-eyes") {
    const e = m.eyes as Record<string, unknown>;
    if (!e || typeof e !== "object") throw Error("Invalid eyes");
    for (const key of Object.keys(e)) {
      if (!["fovTangents", "ipdMeters", "renderWidth", "renderHeight"].includes(key)) {
        throw Error(`Unknown eyes field ${key}`);
      }
    }
    const tangents = vector(e.fovTangents, 4, 10);
    if (tangents.some((t) => t < 0.05)) throw Error("Invalid tangent");
    const size = (n: unknown) => {
      if (n === undefined) return undefined;
      if (!Number.isInteger(n) || (n as number) < 64 || (n as number) > 8192) {
        throw Error("Invalid render size");
      }
      return n as number;
    };
    const ipd = e.ipdMeters;
    if (ipd !== undefined && !(finite(ipd, 1) && (ipd === 0 || (ipd >= 0.04 && ipd <= 0.09)))) {
      throw Error("Invalid IPD");
    }
    const renderWidth = size(e.renderWidth), renderHeight = size(e.renderHeight);
    return {
      version: 1,
      type: "display-eyes",
      eyes: {
        fovTangents: tangents as [number, number, number, number],
        ...(ipd === undefined ? {} : { ipdMeters: ipd as number }),
        ...(renderWidth === undefined ? {} : { renderWidth }),
        ...(renderHeight === undefined ? {} : { renderHeight }),
      },
    };
  }
  if (m.type === "controller-models") {
    return { version: 1, type: "controller-models", hidden: flag(m.hidden) };
  }
  if (m.type === "desktop-m2") {
    if (!Number.isSafeInteger(m.request) || (m.request as number) < 0 ||
      (m.hand !== "left" && m.hand !== "right")) throw Error("Invalid M2 request");
    return { version: 1, type: "desktop-m2", request: m.request as number, hand: m.hand, down: flag(m.down) };
  }
  if (m.type === "desktop-key") {
    if (typeof m.code !== "string" || !/^[A-Za-z0-9]{1,24}$/.test(m.code)) {
      throw Error("Invalid key code");
    }
    return { version: 1, type: "desktop-key", code: m.code, down: flag(m.down) };
  }
  if (m.type === "vrchat-text") {
    if (m.to !== "clipboard" && m.to !== "chatbox") throw Error("Invalid text target");
    const limit = m.to === "chatbox" ? 144 : 2048;
    if (typeof m.text !== "string" || m.text.length > limit) throw Error("Invalid text");
    return { version: 1, type: "vrchat-text", text: m.text, to: m.to };
  }
  if (m.type === "xr-views") {
    if (!Array.isArray(m.views) || m.views.length !== 2) throw Error("Expected two views");
    const views = m.views.map((raw) => {
      const v = raw as Record<string, unknown>;
      if (v.eye !== "left" && v.eye !== "right") throw Error("Invalid eye");
      return {
        eye: v.eye as XrHand,
        projection: vector(v.projection, 16, 1e6),
        position: vector(v.position, 3, 1) as Vec3,
        rotation: vector(v.rotation, 4, 2) as Quat,
      };
    });
    const size = (n: unknown) =>
      n === undefined ? undefined : Number.isInteger(n) && (n as number) >= 16 &&
          (n as number) <= 8192
        ? n as number
        : (() => {
          throw Error("Invalid size");
        })();
    return {
      version: 1,
      type: "xr-views",
      views,
      recommendedWidth: size(m.recommendedWidth),
      recommendedHeight: size(m.recommendedHeight),
    };
  }
  throw Error("Unknown XR message type");
}

/**
 * Frustum tangents of a WebGL-style column-major perspective matrix (possibly off-centre).
 * Returns positive magnitudes: left = tan of the angle to the left edge, and so on.
 */
export function projectionTangents(m: number[]) {
  // x_ndc = (m0 x + m8 z) / -z → at the edges x/-z = (±1 + m8) / m0, likewise for y.
  const [a, b, c, d] = [m[0], m[5], m[8], m[9]];
  if (!(a > 0 && b > 0)) throw Error("Not a perspective projection");
  return {
    left: (1 - c) / a,
    right: (1 + c) / a,
    down: (1 - d) / b,
    up: (1 + d) / b,
  };
}

/**
 * The driver is configured with one left-eye frustum mirrored for the right eye. Use the
 * union of both eyes (after mirroring) so the stream never shows less than the headset.
 */
export function suggestProfile(views: XrViewMessage): SuggestedProfile {
  const left = views.views.find((v) => v.eye === "left")!;
  const right = views.views.find((v) => v.eye === "right")!;
  const l = projectionTangents(left.projection), r = projectionTangents(right.projection);
  const round = (n: number) => Math.round(n * 1e4) / 1e4;
  return {
    fovTanLeft: round(Math.max(l.left, r.right)),
    fovTanRight: round(Math.max(l.right, r.left)),
    fovTanUp: round(Math.max(l.up, r.up)),
    fovTanDown: round(Math.max(l.down, r.down)),
    ipdMeters: round(Math.hypot(
      right.position[0] - left.position[0],
      right.position[1] - left.position[1],
      right.position[2] - left.position[2],
    )),
    ...(views.recommendedWidth && views.recommendedHeight
      ? { renderWidth: views.recommendedWidth, renderHeight: views.recommendedHeight }
      : {}),
  };
}

type Send = (type: string, payload: unknown) => Promise<unknown>;
/**
 * Latest-wins driver writer: one request in flight; each device channel keeps only its newest
 * pending command, so a slow socket drops intermediate poses instead of queueing latency.
 */
export class XrDriverWriter {
  private pending = new Map<string, [string, unknown]>();
  private running: Promise<void> | null = null;
  private lastInput = new Map<XrHand, string>();
  private modelsHidden = false;
  failures = 0;
  lastError: string | undefined;
  constructor(private send: Send) {}
  apply(frame: XrFrameMessage): Promise<void> {
    // The sequence comes back with each frame rendered from this pose (latency measurement).
    if (frame.head) {
      this.pending.set("head", ["SETHMDPOSE", { ...frame.head, sequence: frame.sequence }]);
    }
    for (const side of ["left", "right"] as const) {
      const state = frame[side];
      if (state?.pose) {
        this.pending.set(`${side}:pose`, ["SETCONTROLLERPOSE", {
          hand: side,
          position: state.pose.position,
          rotation: state.pose.rotation,
          ...(state.pose.velocity ? { velocity: state.pose.velocity } : {}),
          ...(state.pose.angularVelocity ? { angularVelocity: state.pose.angularVelocity } : {}),
          // 0 means "no client time" to the driver, so the clock's first instant becomes 1 µs.
          ...(frame.time === undefined
            ? {}
            : { clientTimeUs: Math.max(1, Math.round(frame.time * 1000)) }),
        }]);
      }
      if (state?.input) {
        const key = JSON.stringify(state.input);
        if (this.lastInput.get(side) !== key) {
          this.lastInput.set(side, key);
          this.pending.set(`${side}:input`, ["SETCONTROLLERINPUT", { hand: side, ...state.input }]);
        }
      }
    }
    return this.running ??= this.drain().finally(() => {
      this.running = null;
    });
  }
  /** The models as last set: hidden, and whether hidden hands aim along VRChat's ray. */
  models = { hidden: false, vrchatAim: false };
  /**
   * Shows or hides both controller models. `vrchatAim` (hidden only) switches to the variant whose
   * tip is VRChat's own pointer ray, so SteamVR and PetPlay aim along the line VRChat does.
   */
  setModelsHidden(hidden: boolean, vrchatAim = false): Promise<void> {
    this.modelsHidden ||= hidden;
    const aim = hidden && vrchatAim ? "vrchat" : "tip";
    this.models = { hidden, vrchatAim: aim === "vrchat" };
    for (const hand of ["left", "right"] as const) {
      this.pending.set(`${hand}:model`, ["SETCONTROLLERMODEL", { hand, hidden, aim }]);
    }
    return this.running ??= this.drain().finally(() => {
      this.running = null;
    });
  }
  /** Returns the head and hands to the driver's own defaults and releases all inputs. */
  async release(): Promise<void> {
    this.pending.clear();
    await this.running;
    this.lastInput.clear();
    const modelsHidden = this.modelsHidden;
    this.modelsHidden = false;
    const results = await Promise.allSettled([
      this.send("SETHMDPOSE", { clear: true }),
      ...(["left", "right"] as const).flatMap((hand) => [
        this.send("SETCONTROLLERPOSE", { hand, clear: true }),
        this.send("SETCONTROLLERINPUT", { hand }),
        // Only after a client hid them: drivers without Touch emulation refuse the command.
        ...(modelsHidden ? [this.send("SETCONTROLLERMODEL", { hand, hidden: false })] : []),
      ]),
    ]);
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
  }
  private async drain() {
    while (this.pending.size) {
      const [key, [type, payload]] = this.pending.entries().next().value!;
      this.pending.delete(key);
      try {
        await this.send(type, payload);
      } catch (error) {
        // A disabled device (e.g. no synthetic controllers) must not stall the head.
        this.failures++;
        this.lastError = `${type}: ${error instanceof Error ? error.message : error}`;
      }
    }
  }
}
