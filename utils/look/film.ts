/**
 * Runs a film (`films/*.ts`) inside the `webxr` actor: a scene set up first, then played for cameras
 * that Klipp moves (https://github.com/pmndrs/klipp). `deno task look film <name>` calls it.
 */
import * as THREE from "three";
import {
  BasicMultiChannelPerlinNoise,
  BlendCurves,
  HardLockToTargetBody,
  Klipp,
  LensExtension,
  RotateWithFollowTargetAim,
  targetPose,
  type TargetPose,
  VirtualCamera,
} from "@pmndrs/klipp";
import { PostMan } from "../../submodules/stageforge/mod.ts";
import { recordingNow } from "../../classes/environment/audioRecording.ts";
import type { CameraSample } from "../../classes/environment/cameraTrack.ts";
import type { PlaytestContext, PlaytestStep } from "../playtest.ts";
import { ask, type Split, useSplit } from "../../tests/playtest/lib/split.ts";
import { type DevicePose, type Person, people, showSet } from "./standIns.tsx";

type Vec3 = readonly [number, number, number];

/** The camera in the user's eyes, which films until another is shown. */
export const EYES = "eyes";

export type Stage = PlaytestContext & {
  /**
   * Turns the user's head to `at` within `seconds`, and keeps it there while that moves. What faces
   * the user follows, as in the headset.
   */
  look(at: () => Vec3 | THREE.Vector3, seconds?: number): void;
  /**
   * A camera at rest, to give a Klipp Body and Aim to. A little of a hand's unrest is in it;
   * `handheld: 0` takes it out.
   */
  camera(name: string, options: { fovYDeg: number; handheld?: number }): VirtualCamera;
  /** Moves the picture to that camera within `seconds`, or cuts to it. */
  show(name: string, seconds?: number): void;
  /** Something for a camera to follow or look at: where `at` says it is, every frame. */
  target(at: () => Vec3 | THREE.Vector3): TargetPose;
  /** Calls `draw` every frame for `seconds`, with how far along it is (0 to 1). */
  during(seconds: number, draw?: (t: number) => void): Promise<void>;
  /** Someone else in the scene, with a headset and controllers. */
  addPerson(person: Person): void;
  /**
   * Starts an app (a folder with an `actor.tsx`, like `mods/apps/cube`) in front of the user, and
   * answers its actor.
   */
  startApp(dir: URL): Promise<string>;
  /** The same app as `friend` has it: a second participant, who is not drawn. */
  startCopy(dir: URL, app: string, friend: string): Promise<string>;
};

export type Film = {
  /** `#rrggbb`: the air, which the floor fades into. */
  background?: string;
  size?: readonly [width: number, height: number];
  /** Not filmed. */
  setUp(stage: Stage): Promise<void>;
  play(stage: Stage): Promise<void>;
};

/** For type checking a film where it is written. */
export const film = (film: Film): Film => film;

export const FILM_DEFAULTS = {
  background: "#262033",
  size: [1920, 1080],
} as const;

/** Vertical, in degrees: less than one sees, so that things are large enough in a video. */
const EYES_FOV = 48;

const HANDHELD = { position: 0.006, degrees: 0.22, frequency: 0.35 };

/** Slow at both ends: how a person moves their hand to somewhere. */
export function ease(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * x * (x * (x * 6 - 15) + 10);
}

/** Between the scene's frames while the film plays, in ms of the film. */
let gaps: number[] = [];
let playing = false;

/** How many frames of a video at `fps` had no new scene to show. */
export const sceneFramesMissed = (fps: number): number =>
  gaps.reduce((sum, gap) => sum + Math.max(0, Math.ceil(gap * fps / 1000 - 0.5) - 1), 0);

function createStage(ctx: PlaytestContext, split: Split, view: string): Stage {
  const klipp = new Klipp();
  const cameras = new Map<string, VirtualCamera>();
  const targets: { pose: TargetPose; at: () => Vec3 | THREE.Vector3 }[] = [];
  let shot = 0;
  let last = performance.now();
  const { xrDevice: head } = ctx.host as unknown as {
    xrDevice: {
      position: DevicePose["position"];
      quaternion: DevicePose["quaternion"] & {
        set(x: number, y: number, z: number, w: number): void;
      };
    };
  };
  const eyes = targetPose.create();
  eyes.hasRotation = true;
  type Gaze = { at: () => Vec3 | THREE.Vector3; from: THREE.Quaternion; since: number; ms: number };
  let gaze: Gaze | null = null;
  const turnHead = (now: number) => {
    if (gaze) {
      const at = gaze.at();
      const turn = new THREE.Quaternion().setFromRotationMatrix(
        new THREE.Matrix4().lookAt(
          new THREE.Vector3().copy(head.position),
          at instanceof THREE.Vector3 ? at : new THREE.Vector3(...at),
          THREE.Object3D.DEFAULT_UP,
        ),
      );
      const t = gaze.ms > 0 ? ease((now - gaze.since) / gaze.ms) : 1;
      const { x, y, z, w } = gaze.from.clone().slerp(turn, t);
      head.quaternion.set(x, y, z, w);
    }
    const { position: p, quaternion: q } = head;
    [eyes.position[0], eyes.position[1], eyes.position[2]] = [p.x, p.y, p.z];
    [eyes.rotation[0], eyes.rotation[1], eyes.rotation[2], eyes.rotation[3]] = [q.x, q.y, q.z, q.w];
  };
  const follow = () => {
    for (const { pose, at } of targets) {
      const now = at();
      const [x, y, z] = now instanceof THREE.Vector3 ? now.toArray() : now;
      pose.position[0] = x;
      pose.position[1] = y;
      pose.position[2] = z;
    }
  };
  const every = () => {
    const now = performance.now();
    turnHead(now);
    follow();
    klipp.update((now - last) / 1000);
    if (playing) gaps.push(now - last);
    last = now;
    const { position, quaternion, fov } = klipp.shot;
    PostMan.PostMessage({
      target: view,
      type: "FILMCAMERA",
      payload: {
        at: recordingNow(),
        shot,
        position: [...position] as CameraSample["position"],
        quaternion: [...quaternion] as CameraSample["quaternion"],
        fovYDeg: fov,
      } satisfies CameraSample,
    });
  };
  // deno-lint-ignore no-explicit-any
  const internal = (ctx.host.rootStore.getState() as any).internal;
  internal.scheduler.register(every, { priority: -1e9 + 2, rootId: internal.rootId });

  let seed = 0;
  let copies = 0;
  const stage: Stage = {
    ...ctx,
    look(at, seconds = 0.6) {
      const { x, y, z, w } = head.quaternion;
      const from = new THREE.Quaternion(x, y, z, w);
      gaze = { at, from, since: performance.now(), ms: seconds * 1000 };
    },
    camera(name, { fovYDeg, handheld = 1 }) {
      const camera = new VirtualCamera(name);
      camera.addExtension(new LensExtension({ fov: fovYDeg }));
      const { position, degrees, frequency } = HANDHELD;
      camera.addNoise(
        new BasicMultiChannelPerlinNoise({
          positionAmplitude: [position, position, position],
          rotationAmplitude: [degrees, degrees, degrees / 2],
          frequencyGain: frequency,
          amplitudeGain: handheld,
          seed: ++seed,
        }),
      );
      klipp.add(camera);
      cameras.set(name, camera);
      return camera;
    },
    show(name, seconds = 0) {
      const next = cameras.get(name);
      if (!next) throw new Error(`no camera "${name}"; there is ${[...cameras.keys()].join(", ")}`);
      klipp.defaultBlend = { curve: BlendCurves.easeInOut, time: seconds };
      for (const camera of cameras.values()) camera.priority = camera === next ? 1 : 0;
      if (seconds === 0) shot++;
    },
    target(at) {
      const pose = targetPose.create();
      targets.push({ pose, at });
      follow();
      return pose;
    },
    async during(seconds, draw) {
      const start = performance.now();
      for (let t = 0; t < 1;) {
        t = Math.min(1, (performance.now() - start) / 1000 / seconds);
        draw?.(t);
        await ctx.frames(1);
      }
    },
    addPerson: (person) => void people.set(person),
    async startApp(dir) {
      const app = String(await PostMan.create(new URL("actor.tsx", dir).href));
      await ask(app, "START", {
        webxr: split.webxr,
        sourceId: `actor-${dir.pathname.split("/").at(-2)}`,
        owner: null,
      });
      return app;
    },
    async startCopy(dir, app, friend) {
      const copy = String(await PostMan.create(new URL("actor.tsx", dir).href));
      const names = new URL("../../classes/sharedScene/displayDelegate.ts", import.meta.url).href;
      await inActor(
        copy,
        `(await import(${JSON.stringify(names)})).setLocalParticipantName(${
          JSON.stringify(friend)
        });`,
      );
      await ask(copy, "START", {
        webxr: split.webxr,
        sourceId: `copy-${++copies}`,
        owner: app,
      });
      return copy;
    },
  };
  const camera = stage.camera(EYES, { fovYDeg: EYES_FOV, handheld: 0.5 });
  camera.body = new HardLockToTargetBody(eyes);
  camera.aim = new RotateWithFollowTargetAim(eyes);
  stage.show(EYES);
  return stage;
}

/** Runs `code` in an actor, with its `state` in scope. */
export async function inActor(actor: string, code: string): Promise<void> {
  const result = await ask<{ ok: boolean; error?: string }>(actor, "EVALJS", { code });
  if (!result.ok) throw new Error(result.error);
}

/** The film as steps for `runPlaytestStep`: getting ready, and what is filmed. */
export function filmSteps(film: Film, view: string): PlaytestStep[] {
  let stage: Stage | null = null;
  return [
    {
      name: "set-up",
      run: async (ctx) => {
        const split = await useSplit(ctx);
        if (!split) return;
        await ask(split.rig, "SHOWTO", { view });
        showSet(film.background ?? FILM_DEFAULTS.background);
        stage = createStage(ctx, split, view);
        await film.setUp(stage);
        // The first frame has everything in it, and the cameras have come to rest.
        await stage.during(1);
      },
    },
    {
      name: "play",
      run: async (ctx) => {
        if (!stage) throw new Error("the set-up failed");
        // Checks and notes belong to the step they are made in.
        gaps = [];
        playing = true;
        try {
          await film.play({ ...stage, ...ctx });
        } finally {
          playing = false;
        }
      },
    },
  ];
}
