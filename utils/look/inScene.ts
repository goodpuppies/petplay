/**
 * The half of `deno task look` that runs inside the `webxr` actor (through the agent REPL's
 * `/eval`): finds things in the scene and works out where a camera has to be to show them.
 */
import * as THREE from "three";
import type { CaptureCamera } from "../../petplay/desktopView.ts";
import { sceneOverlays } from "../../classes/mods/contributions.ts";
import { type PlaytestHost, startPlaytest, waitFrames } from "../playtest.ts";
import { type DevicePose, people, showUser, StandIns, USER, USER_COLOR } from "./standIns.tsx";

type LookHost = PlaytestHost & {
  xrDevice: DevicePose & { controllers: Partial<Record<"left" | "right", DevicePose>> };
};

export type ShotRequest = {
  /** See `TARGET_HELP`. */
  target: string;
  /** See `VIEW_HELP`. */
  from: string;
  aspect: number;
  fovYDeg: number;
  /** Metres from the target's centre; framed to fit when left out. */
  distance?: number;
  background: CaptureCamera["background"];
  /** Shows the test user's headset and controllers. */
  user: boolean;
  /** Keeps the wrist menu in the picture whatever the picture is of. */
  wrist: boolean;
};

export type Aimed = {
  camera: CaptureCamera;
  /** The wrist menu is left out of the picture. */
  wristHidden: boolean;
};

export type FoundTarget = {
  name: string;
  /** Centre, in metres. */
  at: number[];
  /** Along the target's own right, up and out. */
  size: number[];
};

export const TARGET_HELP =
  "all | wrist | head | left | right | window:<id> | text:<words on it> | <x>,<y>,<z>";
export const VIEW_HELP =
  "front | left | right | above | below | behind | corner | eye | <degrees right>,<degrees up> | " +
  "<x>,<y>,<z>";

/** Degrees right and up of the side the target faces, which is the user's side. */
const VIEWS: Record<string, readonly [right: number, up: number]> = {
  front: [0, 0],
  left: [-60, 0],
  right: [60, 0],
  above: [0, 80],
  below: [0, -60],
  behind: [180, 10],
  corner: [38, 24],
};
/** Of the picture is left free around what it shows. */
const MARGIN = 0.08;
/** Around a bare point, and the least that is ever framed. */
const POINT_SIZE = 0.3;
const MIN_SIZE = 0.04;

function sceneOf(host: PlaytestHost): THREE.Object3D {
  const scene = host.rootStore.getState().scene as unknown as THREE.Object3D;
  scene.updateMatrixWorld(true);
  return scene;
}

function numbers(text: string): number[] | null {
  const values = text.split(",").map(Number);
  return text.trim() !== "" && values.every(Number.isFinite) ? values : null;
}

/** Calls `visit` for what is drawn under `root`; whatever has a hidden parent is not. */
function visitShown(root: THREE.Object3D, visit: (object: THREE.Object3D) => void): void {
  for (let node: THREE.Object3D | null = root; node; node = node.parent) {
    if (!node.visible) return;
  }
  const walk = (object: THREE.Object3D) => {
    if (!object.visible || object.userData?.lookStandIn) return;
    visit(object);
    object.children.forEach(walk);
  };
  walk(root);
}

/** Corners of everything drawn under `root`, in scene space. */
function cornersOf(root: THREE.Object3D): THREE.Vector3[] {
  const corners: THREE.Vector3[] = [];
  visitShown(root, (object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    // uikit keeps the matrix of its outermost panel current; those inside it are within it.
    if (isPanel(object) && object !== root && isPanel(object.parent)) return;
    // Grab boxes and other hit areas are meshes nobody sees. A panel's colours are not in its
    // material.
    const materials = [mesh.material].flat();
    const seen = isPanel(object) || materials.some((material) =>
      material && material.visible && material.colorWrite && material.opacity > 0.01
    );
    if (!seen) return;
    let box: THREE.Box3 | null;
    if ((object as THREE.InstancedMesh).isInstancedMesh) {
      const instanced = object as THREE.InstancedMesh;
      if (instanced.count === 0) return;
      instanced.computeBoundingBox();
      box = instanced.boundingBox;
    } else {
      if (!mesh.geometry?.boundingBox) mesh.geometry?.computeBoundingBox();
      box = mesh.geometry?.boundingBox ?? null;
    }
    if (!box || box.isEmpty()) return;
    for (let i = 0; i < 8; i++) {
      const corner = new THREE.Vector3(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z,
      ).applyMatrix4(object.matrixWorld);
      if (corner.toArray().every(Number.isFinite)) corners.push(corner);
    }
  });
  return corners;
}

/** Things people can pick up, except the wrist menu. One without a name of its own gets a number. */
function windows(scene: THREE.Object3D): Map<string, THREE.Object3D> {
  const found = new Map<string, THREE.Object3D>();
  let unnamed = 0;
  visitShown(scene, (object) => {
    const id = object.userData?.spatialElementId;
    if (typeof id === "string" && !found.has(id)) found.set(id, object);
    if (object.userData?.settingsWindowOverlay) found.set("settings", object);
    if (!object.userData?.grabbox) return;
    for (let node: THREE.Object3D | null = object; node; node = node.parent) {
      const { spatialElementId, settingsWindowOverlay, wristMenuActor } = node.userData ?? {};
      if (spatialElementId || settingsWindowOverlay || wristMenuActor !== undefined) return;
    }
    found.set(`box-${++unnamed}`, object);
  });
  return found;
}

function isPanel(object: THREE.Object3D | null): boolean {
  return (object as { size?: { value?: unknown } } | null)?.size?.value != null;
}

function wristMenu(scene: THREE.Object3D): THREE.Object3D | null {
  let menu: THREE.Object3D | null = null;
  visitShown(scene, (object) => {
    if (object.userData?.wristMenuActor !== undefined) menu ??= object;
  });
  return menu;
}

function isInside(object: THREE.Object3D, ancestor: THREE.Object3D | null): boolean {
  for (let node: THREE.Object3D | null = object; node; node = node.parent) {
    if (node === ancestor) return true;
  }
  return false;
}

/** The first text with `words` on it, in the wrist menu only if nothing else has them. */
function findText(scene: THREE.Object3D, words: string): THREE.Object3D | null {
  const menu = wristMenu(scene);
  let found: THREE.Object3D | null = null;
  let inMenu: THREE.Object3D | null = null;
  visitShown(scene, (node) => {
    const text = node.userData?.raythreeUiText?.text;
    if (typeof text !== "string" || !text.toLowerCase().includes(words.toLowerCase())) return;
    if (isInside(node, menu)) inMenu ??= node;
    else found ??= node;
  });
  return found ?? inMenu;
}

type Subject = { corners: THREE.Vector3[]; facing: THREE.Quaternion };

function around(center: THREE.Vector3, size: number): THREE.Vector3[] {
  return [-1, 1].flatMap((x) =>
    [-1, 1].flatMap((y) =>
      [-1, 1].map((z) => new THREE.Vector3(x, y, z).multiplyScalar(size / 2).add(center))
    )
  );
}

function devicePose(host: LookHost, name: string): DevicePose | null {
  if (name === "head") return host.xrDevice;
  if (name === "left" || name === "right") return host.xrDevice.controllers[name] ?? null;
  return null;
}

/** The way the headset looks, level. */
function userFacing(host: LookHost): THREE.Quaternion {
  const { x, y, z, w } = host.xrDevice.quaternion;
  const yaw = new THREE.Euler().setFromQuaternion(new THREE.Quaternion(x, y, z, w), "YXZ").y;
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(0, yaw, 0));
}

function subjectOf(host: LookHost, target: string): Subject {
  const scene = sceneOf(host);
  const point = numbers(target);
  if (point?.length === 3) {
    return { corners: around(new THREE.Vector3(...point), POINT_SIZE), facing: userFacing(host) };
  }
  const device = devicePose(host, target);
  if (device) {
    const { x, y, z } = device.position;
    return { corners: around(new THREE.Vector3(x, y, z), POINT_SIZE), facing: userFacing(host) };
  }
  if (target === "all") {
    const corners = cornersOf(scene);
    const { x, y, z } = host.xrDevice.position;
    corners.push(...around(new THREE.Vector3(x, y, z), POINT_SIZE));
    return { corners, facing: userFacing(host) };
  }
  let object: THREE.Object3D | null = null;
  if (target === "wrist") {
    object = wristMenu(scene);
  } else if (target.startsWith("window:")) {
    const id = target.slice("window:".length);
    const all = windows(scene);
    object = all.get(id) ?? [...all].find(([name]) => name.includes(id))?.[1] ?? null;
  } else if (target.startsWith("text:")) {
    object = findText(scene, target.slice("text:".length));
  } else {
    throw new Error(`unknown target "${target}"; use ${TARGET_HELP}`);
  }
  if (!object) throw new Error(`"${target}" is not shown; \`look list\` has what is`);
  const corners = cornersOf(object);
  if (corners.length === 0) throw new Error(`"${target}" has nothing visible in it`);
  if (!target.startsWith("text:")) {
    return { corners, facing: object.getWorldQuaternion(new THREE.Quaternion()) };
  }
  // A text's own axes are upside down, and words alone do not show where they are.
  let panel: THREE.Object3D = object;
  for (let node = panel.parent; node; node = node.parent) if (isPanel(node)) panel = node;
  const sphere = new THREE.Box3().setFromPoints(corners).getBoundingSphere(new THREE.Sphere());
  return {
    corners: around(sphere.center, sphere.radius * 3),
    facing: panel.getWorldQuaternion(new THREE.Quaternion()),
  };
}

/** The corners' box along the camera's (or any) axes. */
function boxAlong(corners: readonly THREE.Vector3[], axes: THREE.Quaternion): THREE.Box3 {
  const inverse = axes.clone().invert();
  return new THREE.Box3().setFromPoints(
    corners.map((corner) => corner.clone().applyQuaternion(inverse)),
  );
}

let afterPicture: (() => Promise<void>) | null = null;

/**
 * Raises the wrist menu for a picture of it, and leaves it out of pictures of anything else: it hangs
 * off a hand and gets in the way. Not from the eyes, which see what the headset does, nor when a
 * script raised it. Answers whether it is left out; `pictureTaken` undoes it.
 */
async function arrangeWristMenu(host: LookHost, request: ShotRequest): Promise<boolean> {
  await pictureTaken();
  const scene = sceneOf(host);
  const menu = wristMenu(scene);
  if (!menu) return false;
  const { target } = request;
  const text = target.startsWith("text:") ? findText(scene, target.slice("text:".length)) : null;
  const session = startPlaytest(host);
  if (target === "wrist" || (text && isInside(text, menu))) {
    afterPicture = await session.raiseWristMenu();
    return false;
  }
  if (request.wrist || request.from === "eye" || !session.wristMenuLowered()) return false;
  menu.visible = false;
  afterPicture = () => {
    menu.visible = true;
    return Promise.resolve();
  };
  return true;
}

/** Puts back what `aim` changed for the picture. */
export async function pictureTaken(): Promise<void> {
  const undo = afterPicture;
  afterPicture = null;
  await undo?.();
}

/** Gets the scene ready for `request`, and says where the camera has to be. */
export async function aim(host: LookHost, request: ShotRequest): Promise<Aimed> {
  showUser(request.user);
  const wristHidden = await arrangeWristMenu(host, request);
  try {
    return { camera: await cameraFor(host, request), wristHidden };
  } catch (error) {
    await pictureTaken();
    throw error;
  }
}

async function cameraFor(host: LookHost, request: ShotRequest): Promise<CaptureCamera> {
  // What was just done has to reach the scene, and the scene the view.
  await waitFrames(host, SETTLE_FRAMES);
  const { fovYDeg, background } = request;
  const camera = (position: THREE.Vector3, quaternion: THREE.Quaternion): CaptureCamera => ({
    position: position.toArray(),
    quaternion: quaternion.toArray() as [number, number, number, number],
    fovYDeg,
    background,
    bystander: request.from !== "eye",
  });
  if (request.from === "eye") {
    const { position: p, quaternion: q } = host.xrDevice;
    return camera(new THREE.Vector3(p.x, p.y, p.z), new THREE.Quaternion(q.x, q.y, q.z, q.w));
  }
  const { corners, facing } = subjectOf(host, request.target);
  const view: readonly number[] | null = VIEWS[request.from] ?? numbers(request.from);
  if (view?.length === 3) {
    const position = new THREE.Vector3().fromArray([...view]);
    const center = new THREE.Box3().setFromPoints(corners).getCenter(new THREE.Vector3());
    const look = new THREE.Matrix4().lookAt(position, center, THREE.Object3D.DEFAULT_UP);
    return camera(position, new THREE.Quaternion().setFromRotationMatrix(look));
  }
  if (view?.length !== 2) throw new Error(`unknown view "${request.from}"; use ${VIEW_HELP}`);
  const turn = new THREE.Euler(
    THREE.MathUtils.degToRad(-view[1]!),
    THREE.MathUtils.degToRad(view[0]!),
    0,
    "YXZ",
  );
  const quaternion = facing.clone().multiply(new THREE.Quaternion().setFromEuler(turn));
  const box = boxAlong(corners, quaternion);
  const center = box.getCenter(new THREE.Vector3());
  const tanY = Math.tan(THREE.MathUtils.degToRad(fovYDeg) / 2) * (1 - MARGIN);
  const tanX = tanY * request.aspect;
  const inverse = quaternion.clone().invert();
  let distance = request.distance ?? 0;
  if (request.distance == null) {
    for (const corner of corners) {
      const { x, y, z } = corner.clone().applyQuaternion(inverse).sub(center);
      distance = Math.max(distance, z + Math.abs(x) / tanX, z + Math.abs(y) / tanY);
    }
    distance = Math.max(distance, MIN_SIZE / 2 / tanY);
  }
  return camera(center.setZ(center.z + distance).applyQuaternion(quaternion), quaternion);
}

/** What a picture can be taken of right now. */
export function listTargets(host: LookHost): FoundTarget[] {
  const scene = sceneOf(host);
  const names = [
    "head",
    "left",
    "right",
    ...(wristMenu(scene) ? ["wrist"] : []),
    ...[...windows(scene).keys()].map((id) => `window:${id}`),
  ];
  const round = (vector: THREE.Vector3) => vector.toArray().map((v) => Math.round(v * 1000) / 1000);
  return names.flatMap((name) => {
    const device = devicePose(host, name);
    if (device) {
      const { x, y, z } = device.position;
      return [{ name, at: round(new THREE.Vector3(x, y, z)), size: [] }];
    }
    try {
      const { corners, facing } = subjectOf(host, name);
      const box = boxAlong(corners, facing);
      return [{
        name,
        at: round(box.getCenter(new THREE.Vector3()).applyQuaternion(facing)),
        size: round(box.getSize(new THREE.Vector3())),
      }];
    } catch {
      return []; // Nothing visible in it.
    }
  });
}

/** Texts on show, to find something by, and to check wording without a picture. */
export function listTexts(host: LookHost): string[] {
  const texts = new Set<string>();
  visitShown(sceneOf(host), (object) => {
    const text = object.userData?.raythreeUiText?.text;
    if (typeof text === "string" && text.trim()) texts.add(text);
  });
  return [...texts];
}

const SETTLE_FRAMES = 6;
const OVERLAY_ID = "look-stand-ins";

/** Puts the test user in the scene, with the hands lowered. */
export async function setUp(host: LookHost): Promise<void> {
  if (sceneOverlays.get().some(({ id }) => id === OVERLAY_ID)) return;
  const session = startPlaytest(host);
  // Fails until the menu is there, and `look` tries again.
  await session.faceWristMenu();
  await session.lowerWristMenu();
  people.set({
    id: USER,
    color: USER_COLOR,
    devices: {
      head: () => host.xrDevice,
      left: () => host.xrDevice.controllers.left ?? null,
      right: () => host.xrDevice.controllers.right ?? null,
    },
  });
  sceneOverlays.set({ id: OVERLAY_ID, Component: StandIns });
  await waitFrames(host, 10);
}
