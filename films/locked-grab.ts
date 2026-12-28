/**
 * Someone tries to take a screen out of Alice's hands: a lock with her name floats up, and the screen
 * stays with her. `deno task look film locked-grab`
 */
import * as THREE from "three";
import { FollowBody, HardLookAtAim, spline, SplineDollyBody } from "@pmndrs/klipp";
import { ease, film, inActor } from "../utils/look/film.ts";
import { aim, squeeze } from "../tests/playtest/lib/steps.ts";
import { ask } from "../tests/playtest/lib/split.ts";
import { participantColor } from "../classes/environment/sharedPointers.tsx";
import { recordingNow } from "../classes/environment/audioRecording.ts";
import { carriedAt, CENTER } from "./dummy-screen/motion.ts";

const SCREEN = new URL("./dummy-screen/", import.meta.url);
const FRIEND = "Alice";
/** What everyone else sees of someone's motion is this old (`PoseSmoother`). */
const SEEN_LATER_MS = 100;

/** The user's right hand: at rest, and reaching out. */
const REST = new THREE.Vector3(0.22, 1.02, -0.18);
const REACH = new THREE.Vector3(0.2, 1.22, -0.42);
/** Where on the screen they grab, from its centre. */
const GRAB = new THREE.Vector3(0.05, -0.12, 0.015);

const screenMatrix = () => {
  const { position, orientation, scale } = carriedAt(recordingNow() - SEEN_LATER_MS);
  return new THREE.Matrix4().compose(
    new THREE.Vector3(...position),
    new THREE.Quaternion(...orientation),
    new THREE.Vector3(...scale),
  );
};
const onScreen = (x: number, y: number, z: number) =>
  new THREE.Vector3(x, y, z).applyMatrix4(screenMatrix());

let app = "";

export default film({
  async setUp(stage) {
    app = await stage.startApp(SCREEN);
    const alice = await stage.startCopy(SCREEN, app, FRIEND);
    const motion = new URL("motion.ts", SCREEN).href;
    await inActor(
      alice,
      `const { carriedAt } = await import(${JSON.stringify(motion)});
       const got = await state.place.hold("pose");
       if (!got.ok) throw new Error("Alice could not take the screen");
       setInterval(() => state.place.live({ pose: carriedAt() }), 1000 / 60);`,
    );
    await stage.waitFor(
      async () => (await ask<{ heldBy: string | null }>(app, "STATUS")).heldBy === FRIEND,
      "Alice has the screen",
    );

    // Alice stands beside the left edge with her right hand on it, looking at the user.
    const head = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.06, -2.45, 0, "YXZ"));
    const hand = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.35, -0.95, -0.1, "YXZ"));
    stage.addPerson({
      id: FRIEND,
      color: participantColor(FRIEND),
      devices: {
        head: () => ({ position: onScreen(-0.74, 0.2, 0.02), quaternion: head }),
        left: () => ({ position: onScreen(-0.95, -0.4, 0.12), quaternion: hand }),
        right: () => ({ position: onScreen(-0.47, -0.05, 0.05), quaternion: hand }),
      },
    });

    stage.t.input.left.position = [-0.24, 1.0, -0.14];
    aim(stage, "right", REST, new THREE.Vector3(0.24, 0.9, -1));

    const middle = stage.target(() => [CENTER[0] - 0.2, CENTER[1] - 0.03, CENTER[2] + 0.35]);
    // Over the user's shoulder with a long lens, which keeps both of them and the screen together.
    const wide = stage.camera("wide", { fovYDeg: 24, handheld: 0.5 });
    wide.body = new SplineDollyBody({
      spline: spline.create([[1.85, 2.05, 1.7], [1.62, 1.95, 1.5], [1.42, 1.86, 1.32]]),
      automaticDolly: { method: "duration", from: 0, to: 1, duration: 7 },
    });
    wide.aim = new HardLookAtAim(middle);

    const grabbed = stage.target(() => onScreen(GRAB.x - 0.06, GRAB.y + 0.14, 0));
    const close = stage.camera("close", { fovYDeg: 34 });
    close.body = new FollowBody(grabbed, { offset: [0.36, 0.14, 0.88], damping: 0.6 });
    close.aim = new HardLookAtAim(grabbed);
    stage.show("wide");
  },

  async play(stage) {
    const from = new THREE.Vector3();
    const to = new THREE.Vector3();
    const rest = new THREE.Vector3(0.24, 0.9, -1);
    /** `reach` 0 to 1: from rest to pointing at the screen; `pull` in metres, back and to the side. */
    const hand = (reach: number, pull = 0) => {
      from.lerpVectors(REST, REACH, reach).add(new THREE.Vector3(-pull * 0.6, pull * 0.3, pull));
      to.lerpVectors(rest, onScreen(GRAB.x, GRAB.y, GRAB.z), reach);
      to.x -= pull * 1.6;
      aim(stage, "right", from, to);
    };
    const tryToTakeIt = async () => {
      squeeze(stage, "right", true);
      await stage.during(0.35, () => hand(1));
      await stage.during(0.45, (t) => hand(1, 0.12 * ease(t)));
      await stage.during(0.35, () => hand(1, 0.12));
      squeeze(stage, "right", false);
      await stage.during(0.5, (t) => hand(1, 0.12 * (1 - ease(t))));
    };

    await stage.during(1.2);
    await stage.during(0.9, (t) => hand(ease(t)));
    await stage.during(0.4, () => hand(1));
    await tryToTakeIt();
    stage.show("close", 1.1);
    await stage.during(1.3, () => hand(1));
    await tryToTakeIt();
    await stage.during(0.7, (t) => hand(1 - ease(t)));
  },
});
