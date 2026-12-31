/** The focus of VRChat's camera, set with the thumbsticks while its photo is framed. */

export type Focus = {
  /** To what is sharp, in metres. */
  distance: number;
  /** An f-number: smaller blurs more. */
  aperture: number;
};

/** What VRChat's camera takes; nearer than the least distance is at the hands. */
const DISTANCE = { least: 0.3, most: 10 };
const APERTURE = { least: 1.4, most: 32 };
/** A stick held all the way changes its value by this factor in a second. */
const SPEED = 3;
const DEADZONE = 0.2;
/** Longer than this between two frames was a pause. */
const LONGEST_STEP_S = 0.1;

const within = (value: number, { least, most }: { least: number; most: number }) =>
  Math.min(most, Math.max(least, value));

/** Up is 1. The left stick pushes the distance away, the right one opens the aperture. */
export function stepFocus(focus: Focus, left: number, right: number, seconds: number): Focus {
  const factor = (stick: number) => {
    const push = Math.max(0, Math.abs(stick) - DEADZONE) / (1 - DEADZONE) * Math.sign(stick);
    return SPEED ** (push * Math.min(seconds, LONGEST_STEP_S));
  };
  const further = factor(left), wider = factor(right);
  return {
    distance: further === 1 ? focus.distance : within(focus.distance * further, DISTANCE),
    aperture: wider === 1 ? focus.aperture : within(focus.aperture / wider, APERTURE),
  };
}

/** A point this large on the camera's sensor still looks sharp, in mm. */
const SHARP = 0.05;

/** From where to where a photo is sharp, in metres, with a focal length in mm; `far` may be endless. */
export function sharpRange({ distance, aperture }: Focus, zoom: number) {
  const hyperfocal = zoom * zoom / (aperture * SHARP) / 1000;
  return {
    near: distance * hyperfocal / (hyperfocal + distance),
    far: distance < hyperfocal ? distance * hyperfocal / (hyperfocal - distance) : Infinity,
  };
}

/** How far open the iris is drawn, from 0 to 1: the same for each step of the aperture. */
export const openness = (aperture: number): number =>
  1 - Math.log(aperture / APERTURE.least) / Math.log(APERTURE.most / APERTURE.least);
