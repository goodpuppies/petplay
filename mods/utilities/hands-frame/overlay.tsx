/** Watches both hands for the gesture and draws the frame between them. */
import React, { useEffect, useMemo, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame, useThree } from "@react-three/fiber/webgpu";
import { useXRStore } from "@react-three/xr";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { gameInputBlocking } from "@petplay/classes/environment/gameInputBlocking.ts";
import { pulseHand } from "@petplay/classes/environment/haptics.ts";
import { getExternalRayFocus } from "@petplay/classes/environment/externalRayFocus.ts";
import { getHandButtons, setHandsBusy } from "@petplay/classes/environment/handButtons.ts";
import { isHandGrabbing, readFreeHandStickY } from "@petplay/classes/environment/oneHandScale.ts";
import { PetplayElement } from "@petplay/classes/environment/petplayElement.tsx";
import {
  getHandOriginWorldMatrix,
  getHeadObject,
  getTrackedOriginWorldMatrix,
} from "@petplay/classes/environment/trackedOrigins.ts";
import {
  SpatialAudioProvider,
  useSpatialAudio,
} from "@petplay/classes/environment/spatialAudio.tsx";
import { Text } from "@petplay/classes/environment/ui/text.tsx";
import { COLOR as UI_COLOR } from "@petplay/classes/environment/ui/tokens.ts";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { applyGrabThreshold } from "@petplay/classes/directOpenVrInputSource.ts";
import { getHeadsetLens } from "@petplay/classes/headsetLens.ts";
import type { PetplayRenderProps } from "@petplay/classes/renderProps.ts";
import type { SeriesEnd, Shot } from "./actor.ts";
import { CONFIG_CHANNEL, DEFAULT_CONFIG, type HandsFrameConfig } from "./config.ts";
import {
  AROUND,
  beginShot,
  between,
  endShot,
  flashAfter,
  type Look,
  lookAt,
  pendingShot,
  type Rectangle,
  windowRectangle,
  writeAround,
} from "./flash.ts";
import { registerShutter, SHUTTER } from "./shutter.ts";
import { type Focus, focusBehind, focusText, sameFocus, stepFocus } from "./focus.ts";
import { makeFocusShape } from "./focusShape.ts";
import { vrchatShot, zoomFor } from "./vrchatPhoto.ts";
import {
  aboutToFrame,
  CAMERA_CHANNEL,
  CHANNEL,
  controllersApart,
  diagonalBetween,
  FrameGesture,
  FrameTurn,
  type HandInput,
  type HandsView,
  type PicturePlace,
  picturePlace,
  pictureSize,
  PIXELS_PER_METRE,
  readiness,
  seriesPlaces,
  turnedView,
  viewBetween,
  WINDOW_RADIUS,
  zoomed,
} from "./frame.ts";

const HANDS = ["left", "right"] as const;
/** The corner is this far past the controller's grip, about at the fingertips. */
const CORNER_AHEAD = 0.07;
const PRESSED = 0.5;
/** A stick pushed this far walks or turns in the game. */
const STICK_USED = 0.1;
/** It has come to rest after this long: the game keeps the last it saw of it. */
const STICK_REST_MS = 200;
/** The hands start within 60 degrees of straight ahead: hands are often held low. */
const IN_VIEW = Math.tan(Math.PI / 3);
/** Of the frame's lines, a metre away. */
const LINE = 0.004;
/**
 * The lines that divide the frame in nine, only for VRChat's camera: this much of the others' width
 * and opacity. They are as far away as what is looked at, or the eyes see them double: at the focus,
 * else this far, in metres.
 */
const GRID = { width: 0.5, opacity: 0.5, distance: 2 };
/** Of the frame's corners, a metre away: as round as the window's. */
const RADIUS = WINDOW_RADIUS / PIXELS_PER_METRE;
/** Of the lines while the frame is too small for a picture. */
const FAINT = 0.25;
const frameLook = (ready: number, turning = false): Look => ({
  flash: 0,
  sheet: 0,
  lines: FAINT + (1 - FAINT) * ready,
  white: turning ? 0.7 : 0,
  moved: 0,
});
const COLOR = "#5ec8ff";
const RENDER_PROPS: PetplayRenderProps = {
  overlayRole: "stereo",
  overlayKey: "hands-frame",
  dynamicOverlay: true,
  hudOverUi: true,
  hiddenInPictures: true,
  sortOrder: 3,
};
const FOCUS_RENDER_PROPS: PetplayRenderProps = { ...RENDER_PROPS, overlayKey: "hands-frame-focus" };
/** What game input blocking takes for a hand on PetPlay's UI, wherever it points. */
const BLOCKER = { object: { parent: null, userData: { blockGameInput: true } }, anywhere: true };
/** The same while the hands are only about to make a frame. */
const LOOSE_BLOCKER = { ...BLOCKER, loose: true };

/** Without news for this long, whoever took the photo is gone. */
const CAMERA_TIMEOUT_MS = 10_000;

/** The focus of VRChat's camera, when that is open to take the photo. */
async function frameUp(up: boolean): Promise<Focus | null> {
  const target = await PostMan.find("hands_frame");
  if (!target) return null;
  return await PostMan.PostMessage({ target, type: "FRAMEUP", payload: up }, true) as Focus | null;
}

/** Kept from one frame to the next. */
const focusing = {
  /** What the sticks have set. */
  focus: null as Focus | null,
  /** What VRChat last said. */
  told: null as Focus | null,
  /** What the last photos were taken with, which VRChat then says. */
  sent: [] as Focus[],
  /** The sticks were used: from then on it is shown, and photos are taken with it. */
  used: false,
};
/** Photos of a series may still be waiting for the camera when the next frame is up. */
const SENT_KEPT = 30;
/** What was set here stays until it is changed in VRChat. */
function tellFocus(told: Focus): void {
  const { told: before, focus } = focusing;
  focusing.told = told;
  if (focus && [before, ...focusing.sent].some((known) => known && sameFocus(known, told))) return;
  focusing.focus = told;
}

async function askConfig(): Promise<HandsFrameConfig | null> {
  const target = await PostMan.find("hands_frame");
  if (!target) return null;
  return await PostMan.PostMessage(
    { target, type: "GETCONFIG", payload: null },
    true,
  ) as HandsFrameConfig;
}

/** The frame of a series is gone: its pictures are shown there. */
async function endSeries(end: SeriesEnd): Promise<void> {
  const target = await PostMan.find("hands_frame");
  if (target) await PostMan.PostMessage({ target, type: "ENDSERIES", payload: end });
}

/** Resolves once the picture is there, or was not to be had; at once for one of a series. */
async function takePicture(shot: Shot): Promise<void> {
  const target = await PostMan.find("hands_frame");
  if (target) await PostMan.PostMessage({ target, type: "TAKE", payload: shot }, true);
}

/**
 * From the head to its left eye, whose view a picture has: VRChat's window shows that one. The frame
 * and the picture's window face the middle of the head instead, or they look turned away.
 */
function toLeftEye(head: THREE.Matrix4, object: THREE.Object3D): void {
  const eye = (object as THREE.ArrayCamera).cameras?.[0];
  if (eye) head.multiply(inverse.copy(object.matrixWorld).invert()).multiply(eye.matrixWorld);
}

const inverse = new THREE.Matrix4();
const world = new THREE.Matrix4();
const seen = new THREE.Vector3();
const scaled = new THREE.Vector3();
const ahead = new THREE.Vector3();
const turned = new THREE.Quaternion();
const lineColor = new THREE.Color();
const WHITE = new THREE.Color("#ffffff");
const moving: Rectangle = {
  position: new THREE.Vector3(),
  quaternion: new THREE.Quaternion(),
  width: 0,
  height: 0,
  radius: 0,
};
const around = (triangles: (point: number, next: number) => number[]): number[] =>
  Array.from({ length: AROUND }, (_, i) => triangles(i, (i + 1) % AROUND)).flat();

function shape(points: number, index: number[]): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(points * 3), 3));
  const normals = new Float32Array(points * 3).map((_, i) => i % 3 === 2 ? 1 : 0);
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(points * 2), 2));
  geometry.setIndex(index);
  return geometry;
}

/** A camera, one unit wide: over the frame while VRChat's camera takes the photo. */
function cameraShape(): THREE.BufferGeometry {
  const body = new THREE.Shape();
  body.moveTo(-0.5, -0.36);
  for (
    const [x, y] of [[0.5, -0.36], [0.5, 0.26], [0.22, 0.26], [0.13, 0.4], [-0.13, 0.4], [
      -0.22,
      0.26,
    ], [-0.5, 0.26]]
  ) body.lineTo(x, y);
  body.closePath();
  body.holes.push(new THREE.Path().absarc(0, -0.05, 0.22, 0, 2 * Math.PI, true));
  const lens = new THREE.Shape().absarc(0, -0.05, 0.13, 0, 2 * Math.PI, false);
  return new THREE.ShapeGeometry([body, lens as THREE.Shape], 12);
}
/** Of the camera over the frame, a metre away. */
const CAMERA_SIZE = 0.05;

/** From the frame down to the middle of the focus's numbers, a metre away. */
const NUMBERS_BELOW = 0.045;

/** The lines of the frame, and the sheet and the flash inside them, which change their shape on the way. */
function makeSheet() {
  // Its last point is the middle.
  const fill = shape(AROUND + 1, around((i, next) => [AROUND, i, next]));
  const ring = shape(
    2 * AROUND,
    around((i, next) => [i, AROUND + i, AROUND + next, i, AROUND + next, next]),
  );
  const layer = (geometry: THREE.BufferGeometry, color: string, z: number) => {
    const material = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.z = z;
    mesh.frustumCulled = false;
    Object.assign(mesh, { pointerEvents: "none" });
    return mesh;
  };
  const sheet = layer(fill, UI_COLOR.ground, 0);
  const flash = layer(fill, "#ffffff", 0.0005);
  const lines = layer(ring, COLOR, 0.001);
  const icon = cameraShape();
  const camera = layer(icon, COLOR, 0.001);
  const drawn = { width: 0, height: 0, radius: 0 };
  return {
    meshes: [sheet, flash, lines, camera],
    /** In metres. */
    resize({ width, height, radius }: Rectangle, line: number) {
      if (drawn.width === width && drawn.height === height && drawn.radius === radius) return;
      Object.assign(drawn, { width, height, radius });
      writeAround(fill.attributes.position.array, 0, width, height, radius);
      writeAround(ring.attributes.position.array, 0, width, height, radius);
      writeAround(
        ring.attributes.position.array,
        AROUND,
        width + 2 * line,
        height + 2 * line,
        radius + line,
      );
      for (const geometry of [fill, ring]) {
        geometry.attributes.position.needsUpdate = true;
        geometry.computeBoundingSphere();
        geometry.computeBoundingBox();
      }
    },
    /** `size` in metres. */
    placeCamera({ height }: Rectangle, size: number) {
      camera.position.y = height / 2 + size * 0.7;
      camera.scale.set(size, size, 1);
    },
    paint(look: Look, withCamera: boolean) {
      lineColor.set(COLOR).lerp(WHITE, look.white);
      for (
        const [mesh, opacity] of [
          [sheet, look.sheet],
          [flash, look.flash * 0.9],
          [lines, look.lines],
          [camera, withCamera ? look.lines * (1 - look.moved) : 0],
        ] as const
      ) {
        const { material } = mesh;
        mesh.visible = opacity > 0.004;
        const recolored = (mesh === lines || mesh === camera) &&
          !material.color.equals(lineColor);
        if (material.opacity === opacity && !recolored) continue;
        material.opacity = opacity;
        if (recolored) material.color.copy(lineColor);
        // The renderer looks at a material again only then.
        material.needsUpdate = true;
      }
    },
    dispose() {
      fill.dispose();
      ring.dispose();
      icon.dispose();
      for (const { material } of [sheet, flash, lines, camera]) material.dispose();
    },
  };
}

/** The lines that divide what is seen through the frame in nine, from the eyes. */
function makeGrid() {
  // Four lines of four corners each.
  const geometry = shape(
    16,
    [0, 4, 8, 12].flatMap((at) => [0, 1, 2, 0, 2, 3].map((corner) => at + corner)),
  );
  const material = new THREE.MeshBasicMaterial({
    color: COLOR,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  Object.assign(mesh, { pointerEvents: "none" });
  const drawn = { width: 0, height: 0 };
  return {
    mesh,
    draw({ halfWidth, halfHeight }: HandsView, distance: number, opacity: number) {
      mesh.position.z = -distance;
      mesh.scale.set(distance, distance, 1);
      if (material.opacity !== opacity) {
        material.opacity = opacity;
        material.needsUpdate = true;
      }
      if (drawn.width === halfWidth && drawn.height === halfHeight) return;
      Object.assign(drawn, { width: halfWidth, height: halfHeight });
      const half = LINE * GRID.width / 2;
      const { position } = geometry.attributes;
      const line = (at: number, left: number, right: number, bottom: number, top: number) => {
        position.setXY(at, left, bottom);
        position.setXY(at + 1, right, bottom);
        position.setXY(at + 2, right, top);
        position.setXY(at + 3, left, top);
      };
      [-1, 1].forEach((side, i) => {
        const x = side * halfWidth / 3, y = side * halfHeight / 3;
        line(i * 4, x - half, x + half, -halfHeight, halfHeight);
        line(8 + i * 4, -halfWidth, halfWidth, y - half, y + half);
      });
      position.needsUpdate = true;
      geometry.computeBoundingSphere();
      geometry.computeBoundingBox();
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}

export function HandsFrame() {
  // What mods add to the scene is outside of the scene's own provider.
  return (
    <SpatialAudioProvider>
      <Frame />
    </SpatialAudioProvider>
  );
}

function Frame() {
  const camera = useThree((s) => s.camera);
  const renderer = useThree((s) => s.renderer);
  const xrStore = useXRStore();
  const gesture = useMemo(() => new FrameGesture(), []);
  const frameTurn = useMemo(() => new FrameTurn(), []);
  const root = useRef<THREE.Group>(null);
  const sheet = useMemo(makeSheet, []);
  const focusRoot = useRef<THREE.Group>(null);
  const irisRoot = useRef<THREE.Group>(null);
  const focusShape = useMemo(makeFocusShape, []);
  const grid = useMemo(makeGrid, []);
  const throughRoot = useRef<THREE.Group>(null);
  const numbersRoot = useRef<THREE.Group>(null);
  const [numbers, setNumbers] = useState<string[]>([]);
  const steppedAt = useRef(0);
  const audio = useSpatialAudio();
  const wasOn = useRef(false);
  /** Taken with the frame that is up, which stays. */
  const series = useRef<{ at: number; place: PicturePlace }[]>([]);
  /** Where the frame of the series last was, level. */
  const looking = useRef(new THREE.Quaternion());
  const flashedAt = useRef(-Infinity);
  const config = useRef(DEFAULT_CONFIG);
  const gripped = useRef({ left: false, right: false });
  /** Shots that VRChat's camera is not done with: the sticks would fly it. By `at`. */
  const cameraFor = useRef(new Map<number, number>());
  /**
   * The hands are about to make a frame, it is up, or its grips or the camera are not let go yet:
   * input is not for the game.
   */
  const inUse = useRef(false);
  /** Only about to: the sticks still walk. */
  const loosely = useRef(false);
  const walkedAt = useRef(-Infinity);
  /** VRChat's camera is open, so that it takes the photo of this frame. */
  const cameraOpen = useRef(false);
  const temp = useMemo(() => ({
    head: new THREE.Matrix4(),
    hands: { left: new THREE.Matrix4(), right: new THREE.Matrix4() },
    left: new THREE.Vector3(),
    right: new THREE.Vector3(),
    eye: new THREE.Vector3(),
  }), []);

  useEffect(() => void registerShutter(), []);
  useEffect(() => () => sheet.dispose(), [sheet]);
  useEffect(() => () => focusShape.dispose(), [focusShape]);
  useEffect(() => () => grid.dispose(), [grid]);
  useEffect(() => {
    const pointer = {
      getEnabled: () => inUse.current || gesture.mode !== "off",
      getIntersection: () => undefined,
      getPointerCapture: () => loosely.current ? LOOSE_BLOCKER : BLOCKER,
    };
    const undo = [
      ...HANDS.map((hand) => gameInputBlocking.register(pointer, hand)),
      onModMessage(CHANNEL, () => gesture.toggle()),
      onModMessage(CAMERA_CHANNEL, (at) => {
        cameraFor.current.delete(at as number);
        // The others only get their turn now.
        for (const other of cameraFor.current.keys()) {
          cameraFor.current.set(other, performance.now());
        }
      }),
      onModMessage(CONFIG_CHANNEL, (data) => {
        config.current = data as HandsFrameConfig;
      }),
    ];
    askConfig().then((now) => now && (config.current = now)).catch(() => {});
    return () => {
      undo.forEach((run) => run());
      setHandsBusy(false);
    };
  }, [gesture]);

  useFrame(() => {
    const group = root.current;
    if (!group) return;
    const { head, hands, left, right, eye } = temp;
    const pressed = { left: null, right: null } as Record<
      typeof HANDS[number],
      HandInput | null
    >;
    let sticksUsed = false;
    for (const { inputSource } of xrStore.getState().inputSourceStates) {
      const { handedness, gamepad } = inputSource;
      if ((handedness !== "left" && handedness !== "right") || !gamepad) continue;
      // The source has no buttons pressed while the laser is on Settings or the wrist menu.
      const buttons = getHandButtons(handedness);
      if ((buttons?.stick ?? 0) > STICK_USED) sticksUsed = true;
      const grip = buttons?.force != null
        ? applyGrabThreshold(
          buttons.force,
          gripped.current[handedness],
          config.current.grabThreshold,
        )
        : buttons?.squeeze ?? (gamepad.buttons[1]?.value ?? 0) > PRESSED;
      gripped.current[handedness] = grip;
      pressed[handedness] = {
        trigger: buttons?.trigger ?? (gamepad.buttons[0]?.value ?? 0) > PRESSED,
        grip,
        holding: isHandGrabbing(handedness) || (grip && getExternalRayFocus(handedness) !== null),
      };
    }
    const idle = HANDS.every((hand) => {
      const now = pressed[hand];
      return now && !now.grip && !now.trigger && !now.holding;
    });
    if (sticksUsed) walkedAt.current = performance.now();
    const walking = performance.now() - walkedAt.current < STICK_REST_MS;
    let tracked = pressed.left !== null && pressed.right !== null;
    for (const hand of HANDS) {
      if (!getHandOriginWorldMatrix(`${hand}-hand`, hands[hand])) tracked = false;
      temp[hand].set(0, 0, -CORNER_AHEAD).applyMatrix4(hands[hand]);
    }
    const headObject = getHeadObject(renderer, camera);
    getTrackedOriginWorldMatrix("head", headObject, head);
    eye.setFromMatrixPosition(head);
    inverse.copy(head).invert();
    const inView = [left, right].every((corner) => {
      const { x, y, z } = seen.copy(corner).applyMatrix4(inverse);
      return z < 0 && Math.hypot(x, y) < -z * IN_VIEW;
    });

    if (!tracked) gesture.mode = "off";
    const wasTurning = frameTurn.turning;
    frameTurn.step(
      gesture.mode !== "off",
      pressed.left?.trigger === true,
      diagonalBetween(head, left, right),
      config.current.snapToLevel,
    );
    if (frameTurn.turning && !wasTurning) pulseHand("left", "hover");
    const { turn } = frameTurn;
    const distance = controllersApart(hands.left, hands.right);
    const take = tracked && gesture.step(performance.now(), {
      left: pressed.left!,
      right: pressed.right!,
      distance,
      inView,
      ready: gesture.mode !== "off" && readiness(viewBetween(head, left, right, turn)) === 1,
    }, config.current.severalPictures);
    const on = gesture.mode !== "off";
    for (const [at, since] of cameraFor.current) {
      if (performance.now() - since > CAMERA_TIMEOUT_MS) cameraFor.current.delete(at);
    }
    const held = on || cameraFor.current.size > 0 ||
      (inUse.current && (pressed.left?.grip === true || pressed.right?.grip === true));
    loosely.current = !held;
    inUse.current = held ||
      (tracked && aboutToFrame(inUse.current, { distance, inView, idle, walking }));
    const view = on || take ? viewBetween(head, left, right, turn) : null;
    if (on !== wasOn.current) {
      wasOn.current = on;
      setHandsBusy(on);
      if (on) {
        cameraOpen.current = false;
        frameUp(true).then((focus) => {
          cameraOpen.current = focus !== null;
          if (focus) tellFocus(focus);
        }).catch(() => {});
      } else if (!take) void frameUp(false);
      if (!on && series.current.length > 0) {
        const taken = series.current;
        series.current = [];
        const places = seriesPlaces(taken.map(({ place }) => place), eye, looking.current);
        endSeries(taken.map(({ at }, i) => ({ at, place: places[i]! }))).catch(() => {});
      }
      if (on) { for (const hand of HANDS) pulseHand(hand, "hover"); }
    }
    if (on && view) looking.current.copy(turnedView(view.quaternion, -turn));
    // Its photo needs the place in VRChat's world, which an avatar without GPS does not tell.
    const byVrchat = cameraOpen.current &&
      getTrackedOriginWorldMatrix("world-origin", headObject, world);
    const now = performance.now();
    const seconds = (now - steppedAt.current) / 1000;
    steppedAt.current = now;
    if (on && byVrchat && focusing.focus) {
      const next = stepFocus(
        focusing.focus,
        readFreeHandStickY("right"),
        readFreeHandStickY("left"),
        seconds,
      );
      const { distance, aperture } = focusing.focus;
      if (next.distance !== distance || next.aperture !== aperture) focusing.used = true;
      focusing.focus = next;
    }
    const focus = byVrchat && focusing.used ? focusing.focus : null;
    const photoFocus = focus && focusBehind(focus, config.current.focusOffset);
    if (take && view && !byVrchat) toLeftEye(head, headObject);
    const seenByEye = take && view ? viewBetween(head, left, right, turn) : null;
    if (view && seenByEye) {
      for (const hand of HANDS) pulseHand(hand, "click");
      const lens = getHeadsetLens();
      const depth = depthOfHands(view.quaternion);
      const { zoom } = config.current;
      const inPicture = zoomed(seenByEye, zoom);
      const shot: Shot = {
        at: Date.now(),
        eye: lens && { quaternion: turned.setFromRotationMatrix(head).toArray(), lens },
        position: seen.setFromMatrixPosition(head).toArray(),
        quaternion: seenByEye.quaternion.toArray() as [number, number, number, number],
        fovYDeg: THREE.MathUtils.radToDeg(2 * Math.atan(inPicture.halfHeight)),
        ...pictureSize(inPicture),
        // The window is level: the picture is turned in it.
        place: picturePlace(
          eye,
          { ...seenByEye, quaternion: turnedView(view.quaternion, -turn) },
          depth,
        ),
        series: on,
        ...(byVrchat && {
          vrchat: {
            ...vrchatShot(world, eye, zoomed(view, zoom)),
            ...(photoFocus && { focus: photoFocus }),
          },
        }),
      };
      if (byVrchat && photoFocus) focusing.sent = [...focusing.sent, photoFocus].slice(-SENT_KEPT);
      if (byVrchat) {
        cameraFor.current.set(shot.at, now);
        inUse.current = true;
        loosely.current = false;
      }
      const from = frameOf(view);
      audio?.playAtObject(SHUTTER, group, from.position.toArray());
      if (on) {
        series.current.push({ at: shot.at, place: shot.place });
        flashedAt.current = now;
        takePicture(shot).catch(() => {});
      } else {
        beginShot({
          at: performance.now(),
          taken: shot.at,
          from,
          to: windowRectangle(shot.place),
        });
        takePicture(shot).catch(() => {}).finally(() => endShot(shot.at, performance.now()));
      }
    } else if (take) void frameUp(false);
    const pending = on ? null : pendingShot(now);
    group.visible = pending !== null || (on && view !== null);
    if (pending) {
      const look = lookAt(pending, now);
      draw(group, between(pending.from, pending.to, look.moved, moving), look, byVrchat);
    } else if (on && view) {
      const look = frameLook(readiness(view), frameTurn.turning);
      const flash = flashAfter(now - flashedAt.current);
      draw(group, frameOf(view), { ...look, flash, white: Math.max(look.white, flash) }, byVrchat);
    }
    drawFocus(on ? view : null, focus, photoFocus);
    grid.mesh.visible = Boolean(byVrchat);
  });

  /**
   * What is seen through the frame, from the eyes, and the iris over it beside the camera. The lines
   * divide what the picture will have.
   */
  function drawFocus(view: HandsView | null, focus: Focus | null, photo: Focus | null) {
    const through = throughRoot.current;
    if (!through) return;
    through.visible = view !== null;
    const inPicture = view && zoomed(view, config.current.zoom);
    if (view && inPicture) {
      const distance = focus ? focus.distance * scaled.setFromMatrixScale(world).x : GRID.distance;
      through.position.copy(temp.eye);
      through.quaternion.copy(view.quaternion);
      grid.draw(inPicture, distance, frameLook(readiness(view)).lines * GRID.opacity);
    }
    const group = focusRoot.current, iris = irisRoot.current, below = numbersRoot.current;
    if (!group || !iris || !below) return;
    group.visible = iris.visible = below.visible = view !== null && focus !== null;
    if (!view || !inPicture || !focus || !photo) return;
    const scale = scaled.setFromMatrixScale(world).x;
    const opacity = frameLook(readiness(view)).lines;
    const zoom = zoomFor(inPicture);
    focusShape.draw(focus, photo, inPicture, zoom, scale, opacity);
    const next = focusText(focus, photo, zoom);
    setNumbers((now) => now.join() === next.join() ? now : next);
    const { height, position } = frameOf(view);
    const distance = position.distanceTo(temp.eye);
    iris.position.set(
      CAMERA_SIZE * 1.4 * distance,
      height / 2 + CAMERA_SIZE * 0.7 * distance,
      0.001,
    );
    iris.scale.setScalar(distance);
    below.position.set(0, -height / 2 - NUMBERS_BELOW * distance, 0.001);
    below.scale.setScalar(distance);
  }

  function draw(group: THREE.Group, at: Rectangle, look: Look, withCamera: boolean) {
    group.position.copy(at.position);
    group.quaternion.copy(at.quaternion);
    const distance = at.position.distanceTo(temp.eye);
    sheet.resize(at, LINE * distance);
    sheet.placeCamera(at, CAMERA_SIZE * distance);
    sheet.paint(look, withCamera);
  }

  /** How far ahead the hands are, on the way to the middle of the frame. */
  function depthOfHands(quaternion: THREE.Quaternion): number {
    const { left, right, eye } = temp;
    ahead.set(0, 0, -1).applyQuaternion(quaternion);
    return seen.addVectors(left, right).multiplyScalar(0.5).sub(eye).dot(ahead);
  }

  /** The frame, as deep as the hands are, so that the corners are at them. */
  function frameOf({ quaternion, halfWidth, halfHeight }: HandsView): Rectangle {
    const depth = depthOfHands(quaternion);
    return {
      position: temp.eye.clone().addScaledVector(ahead, depth),
      quaternion: quaternion.clone(),
      width: 2 * halfWidth * depth,
      height: 2 * halfHeight * depth,
      radius: Math.min(RADIUS, halfWidth, halfHeight) * depth,
    };
  }

  return (
    <>
      <PetplayElement renderProps={RENDER_PROPS}>
        <group ref={root} visible={false}>
          {sheet.meshes.map((mesh) => <primitive key={mesh.id} object={mesh} />)}
          <group ref={irisRoot} visible={false}>
            {focusShape.iris.map((mesh) => <primitive key={mesh.id} object={mesh} />)}
          </group>
          <group ref={numbersRoot} visible={false}>
            <Container
              pixelSize={0.001}
              pointerEvents="none"
              flexDirection="row"
              gap={18}
              paddingX={14}
              paddingY={8}
              borderRadius={16}
              backgroundColor={UI_COLOR.ground}
              backgroundOpacity={0.8}
            >
              {numbers.map((text, i) => (
                <Text key={i} fontSize={20} color={UI_COLOR.ink}>{text}</Text>
              ))}
            </Container>
          </group>
        </group>
      </PetplayElement>
      <PetplayElement renderProps={FOCUS_RENDER_PROPS}>
        <group ref={throughRoot} visible={false}>
          <primitive object={grid.mesh} />
          <group ref={focusRoot} visible={false}>
            {focusShape.ahead.map((mesh) => <primitive key={mesh.id} object={mesh} />)}
          </group>
        </group>
      </PetplayElement>
    </>
  );
}
