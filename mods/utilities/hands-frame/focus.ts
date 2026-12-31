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

/** Sticks, up is 1: `push` moves the distance away, and `deepen` makes more of the photo sharp. */
export function stepFocus(focus: Focus, push: number, deepen: number, seconds: number): Focus {
  const factor = (stick: number) => {
    const held = Math.max(0, Math.abs(stick) - DEADZONE) / (1 - DEADZONE) * Math.sign(stick);
    return SPEED ** (held * Math.min(seconds, LONGEST_STEP_S));
  };
  const further = factor(push), narrower = factor(deepen);
  return {
    distance: further === 1 ? focus.distance : within(focus.distance * further, DISTANCE),
    aperture: narrower === 1 ? focus.aperture : within(focus.aperture * narrower, APERTURE),
  };
}

/** The focus of the photo: this far behind what the sticks point at, in metres. */
export const focusBehind = (focus: Focus, offset: number): Focus =>
  offset === 0 ? focus : { ...focus, distance: within(focus.distance + offset, DISTANCE) };

/** VRChat keeps less precise numbers than it is sent. */
export const sameFocus = (a: Focus, b: Focus): boolean =>
  Math.abs(a.distance - b.distance) < 1e-3 && Math.abs(a.aperture - b.aperture) < 1e-3;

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

/** Longer than this is not told apart, in metres. */
const LONGEST = 30;

/** In centimetres up to a metre, then in metres. */
export function lengthText(metres: number): string {
  if (metres >= LONGEST) return `${LONGEST}+ m`;
  const centimetres = Math.round(metres * 100);
  return centimetres < 100 ? `${centimetres} cm` : `${metres.toFixed(1)} m`;
}

/** What the sticks have set, and what is sharp in the photo that is taken with `photo`, in words. */
export function focusText(focus: Focus, photo: Focus, zoom: number): string[] {
  const { near, far } = sharpRange(photo, zoom);
  return [`Focus ${lengthText(focus.distance)}`, `Depth of field ${lengthText(far - near)}`];
}
