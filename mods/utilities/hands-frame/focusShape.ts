/**
 * Shows the focus of VRChat's camera: a dot where the sticks point, a ring as far away as what is
 * sharpest, in a tube as long as the photo is sharp, and over the frame an iris as open as the
 * aperture.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { HandsView } from "./frame.ts";
import { type Focus, openness, sharpRange } from "./focus.ts";

const AROUND = 72;
const BLADES = 6;
/** Of the ring, in metres: about around a head and shoulders. */
const RADIUS = 0.3;
/** Up close it is smaller, so that all of the tube is within this much of the frame. */
const FILLS = 0.8;
/** Of the dot in the middle, a metre away. */
const DOT = 0.005;
/** Of the ring's line, a metre away. */
const LINE = 0.006;
/** The tube ends here when everything behind it is sharp too. */
const FURTHEST = 30;
/** Of the iris, a metre away. */
const IRIS = 0.03;
const COLOR = "#3dff6e";
/** Around the ring and the dot, for bright places. */
const EDGE = { color: "#000000", width: 0.002 };
const OPACITY = { ring: 1, edge: 0.55, end: 0.5, tube: 0.2, iris: 0.5, rim: 1 };

/** A band between two circles, seen from both sides. */
function band(color = COLOR) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(AROUND * 2 * 3), 3),
  );
  const normals = new Float32Array(AROUND * 2 * 3).map((_, i) => i % 3 === 2 ? 1 : 0);
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(AROUND * 4), 2));
  geometry.setIndex(
    Array.from({ length: AROUND }, (_, i) => {
      const next = (i + 1) % AROUND, a = AROUND + i, b = AROUND + next;
      return [i, a, b, i, b, next, i, b, a, i, next, b];
    }).flat(),
  );
  const material = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  Object.assign(mesh, { pointerEvents: "none" });
  const position = geometry.attributes.position;
  return {
    mesh,
    /** One edge and then the other: how far out, by angle, and how far ahead. */
    shape(
      first: (angle: number) => number,
      z1: number,
      second: (angle: number) => number,
      z2: number,
    ) {
      for (let i = 0; i < AROUND; i++) {
        const angle = i / AROUND * 2 * Math.PI;
        const x = Math.cos(angle), y = Math.sin(angle), r1 = first(angle), r2 = second(angle);
        position.setXYZ(i, x * r1, y * r1, -z1);
        position.setXYZ(AROUND + i, x * r2, y * r2, -z2);
      }
      position.needsUpdate = true;
      geometry.computeBoundingSphere();
      geometry.computeBoundingBox();
    },
    paint(opacity: number) {
      if (material.opacity === opacity) return;
      material.opacity = opacity;
      // The renderer looks at a material again only then.
      material.needsUpdate = true;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}

export function makeFocusShape() {
  const tube = band(), near = band(), far = band(), ring = band(), dot = band();
  const ringEdge = band(EDGE.color), dotEdge = band(EDGE.color);
  const iris = band(), rim = band();
  const all = [tube, near, far, ringEdge, ring, dotEdge, dot, iris, rim];
  let drawn = "";
  const circle = (radius: number) => () => radius;
  return {
    /** In the camera's place, looking the way it does. */
    ahead: [tube, near, far, ringEdge, ring, dotEdge, dot].map(({ mesh }) => mesh),
    /** One unit is a metre at a metre away, around the iris's middle. */
    iris: [iris, rim].map(({ mesh }) => mesh),
    /**
     * The dot is at `focus`, and the ring and its tube at `photo`, with which the photo is taken.
     * `scale` is how large a metre of VRChat's is in the scene.
     */
    draw(
      focus: Focus,
      photo: Focus,
      { halfWidth, halfHeight }: HandsView,
      zoom: number,
      scale: number,
      opacity: number,
    ) {
      const fade = (part: ReturnType<typeof band>, of: number) => part.paint(of * opacity);
      fade(tube, OPACITY.tube);
      for (const end of [near, far]) fade(end, OPACITY.end);
      fade(ring, OPACITY.ring);
      fade(dot, OPACITY.ring);
      for (const edge of [ringEdge, dotEdge]) fade(edge, OPACITY.edge);
      fade(iris, OPACITY.iris);
      fade(rim, OPACITY.rim);
      const fits = FILLS * Math.min(halfWidth, halfHeight);
      const key = [
        focus.distance,
        photo.distance,
        photo.aperture,
        zoom.toFixed(1),
        fits.toFixed(3),
        scale,
      ].join();
      if (key === drawn) return;
      drawn = key;
      const range = sharpRange(photo, zoom);
      const from = range.near * scale, to = Math.min(FURTHEST, range.far) * scale;
      const at = photo.distance * scale, aim = focus.distance * scale;
      const radius = Math.min(RADIUS * scale, fits * from);
      const flat = (part: ReturnType<typeof band>, z: number, line: number) =>
        part.shape(circle(radius), z, circle(radius + line * z), z);
      tube.shape(circle(radius), from, circle(radius), to);
      flat(near, from, LINE / 3);
      flat(far, to, LINE / 3);
      flat(ring, at, LINE);
      dot.shape(circle(0), aim, circle(DOT * aim), aim);
      const behind = 1.002, edge = EDGE.width * at;
      ringEdge.shape(
        circle(radius - edge),
        at * behind,
        circle(radius + LINE * at + edge),
        at * behind,
      );
      dotEdge.shape(
        circle(0),
        aim * behind,
        circle((DOT + EDGE.width) * aim),
        aim * behind,
      );
      const open = openness(focus.aperture);
      const hole = IRIS * (0.12 + 0.8 * open), sector = 2 * Math.PI / BLADES;
      // The blades turn as they open.
      const blades = (angle: number) => {
        const inSector = (((angle + open) % sector) + sector) % sector - sector / 2;
        return hole * Math.cos(sector / 2) / Math.cos(inSector);
      };
      iris.shape(blades, 0, circle(IRIS), 0);
      rim.shape(circle(IRIS), 0, circle(IRIS * 1.12), 0);
    },
    dispose() {
      for (const part of all) part.dispose();
    },
  };
}
