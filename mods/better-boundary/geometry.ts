import type { AltitudeMode, BoundaryConfig, Point2D } from "./types.ts";

export type Vec3 = { x: number; y: number; z: number };

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Centroid of a 2D polygon (average of vertices). */
export function polygonCentroid(points: readonly Point2D[]): Point2D {
  if (points.length === 0) return { x: 0, z: 0 };
  let sx = 0;
  let sz = 0;
  for (const p of points) {
    sx += p.x;
    sz += p.z;
  }
  return { x: sx / points.length, z: sz / points.length };
}

/** Axis-aligned bounding dimensions of the polygon in meters. */
export function polygonBounds(points: readonly Point2D[]): {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  width: number;
  depth: number;
} {
  if (points.length === 0) {
    return { minX: 0, maxX: 0, minZ: 0, maxZ: 0, width: 0, depth: 0 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  return { minX, maxX, minZ, maxZ, width: maxX - minX, depth: maxZ - minZ };
}

/** Total perimeter length in meters. */
export function polygonPerimeter(points: readonly Point2D[]): number {
  if (points.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    total += Math.hypot(b.x - a.x, b.z - a.z);
  }
  return total;
}

/** Scale polygon around its centroid by `(scaleX, scaleZ)`, clamped so it never collapses. */
export function scalePolygon(
  points: readonly Point2D[],
  scaleX: number,
  scaleZ: number,
  minExtent = 0.4,
): Point2D[] {
  const c = polygonCentroid(points);
  const next = points.map((p) => ({
    x: c.x + (p.x - c.x) * scaleX,
    z: c.z + (p.z - c.z) * scaleZ,
  }));
  const b = polygonBounds(next);
  if (b.width < minExtent || b.depth < minExtent) {
    return points.map((p) => ({ ...p }));
  }
  return next;
}

/** Rotate polygon around its centroid by `angleRad` (right-handed Y-up). */
export function rotatePolygon(points: readonly Point2D[], angleRad: number): Point2D[] {
  const c = polygonCentroid(points);
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  return points.map((p) => {
    const dx = p.x - c.x;
    const dz = p.z - c.z;
    return {
      x: c.x + dx * cos - dz * sin,
      z: c.z + dx * sin + dz * cos,
    };
  });
}

/** Translate polygon in XZ. */
export function translatePolygon(points: readonly Point2D[], dx: number, dz: number): Point2D[] {
  return points.map((p) => ({ x: p.x + dx, z: p.z + dz }));
}

/** Create an axis-aligned rectangle centered at `(cx, cz)`. */
export function makeRectPolygon(width: number, depth: number, cx = 0, cz = 0): Point2D[] {
  const hw = width * 0.5;
  const hd = depth * 0.5;
  return [
    { x: cx - hw, z: cz - hd },
    { x: cx + hw, z: cz - hd },
    { x: cx + hw, z: cz + hd },
    { x: cx - hw, z: cz + hd },
  ];
}

/** Distance from 2D point `(px, pz)` to line segment `(ax, az)-(bx, bz)`. */
export function distanceToSegment2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const vx = bx - ax;
  const vz = bz - az;
  const lenSq = vx * vx + vz * vz;
  if (lenSq < 1e-10) return Math.hypot(px - ax, pz - az);
  const t = clamp(((px - ax) * vx + (pz - az) * vz) / lenSq, 0, 1);
  const cx = ax + vx * t;
  const cz = az + vz * t;
  return Math.hypot(px - cx, pz - cz);
}

/** Minimum horizontal distance from `(px, pz)` to any edge of the closed polygon. */
export function distanceToPolygonEdges(
  px: number,
  pz: number,
  points: readonly Point2D[],
): number {
  if (points.length < 2) return Infinity;
  let best = Infinity;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    const d = distanceToSegment2D(px, pz, a.x, a.z, b.x, b.z);
    if (d < best) best = d;
  }
  return best;
}

/** Ray-casting point-in-polygon test in XZ. */
export function pointInPolygon(
  px: number,
  pz: number,
  points: readonly Point2D[],
): boolean {
  if (points.length < 3) return false;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i]!.x;
    const zi = points[i]!.z;
    const xj = points[j]!.x;
    const zj = points[j]!.z;
    const intersect = (zi > pz) !== (zj > pz) &&
      px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Extract an ordered closed 2D floor polygon from OpenVR `HmdQuad_t[]` collision bounds.
 * Each quad has 12 floats (4 corners x xyz). Two corners sit on the floor (lowest Y) and define
 * one wall segment. We chain segments by proximity so arbitrary room-scale polygons come out in
 * continuous perimeter order, and remove near-duplicate consecutive vertices.
 */
export function extractPolygonFromSteamVrQuads(quads: ArrayLike<number>): Point2D[] {
  const quadCount = Math.floor(quads.length / 12);
  if (quadCount <= 0) return [];

  type Seg = { a: Point2D; b: Point2D; used: boolean };
  const segments: Seg[] = [];

  for (let q = 0; q < quadCount; q++) {
    const base = q * 12;
    const corners: Vec3[] = [];
    for (let c = 0; c < 4; c++) {
      corners.push({
        x: Number(quads[base + c * 3]),
        y: Number(quads[base + c * 3 + 1]),
        z: Number(quads[base + c * 3 + 2]),
      });
    }
    // Sort by Y ascending so the two floor corners come first.
    corners.sort((u, v) => u.y - v.y);
    const a: Point2D = { x: corners[0]!.x, z: corners[0]!.z };
    const b: Point2D = { x: corners[1]!.x, z: corners[1]!.z };
    if (Math.hypot(b.x - a.x, b.z - a.z) > 0.02) {
      segments.push({ a, b, used: false });
    }
  }

  if (segments.length < 3) return [];

  // Chain segments end-to-end starting from segment 0.
  const ordered: Point2D[] = [];
  segments[0]!.used = true;
  ordered.push({ ...segments[0]!.a });
  let tail: Point2D = { ...segments[0]!.b };

  for (let step = 1; step < segments.length; step++) {
    let bestIdx = -1;
    let bestFlip = false;
    let bestDist = Infinity;
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i]!;
      if (s.used) continue;
      const dA = Math.hypot(s.a.x - tail.x, s.a.z - tail.z);
      if (dA < bestDist) {
        bestDist = dA;
        bestIdx = i;
        bestFlip = false;
      }
      const dB = Math.hypot(s.b.x - tail.x, s.b.z - tail.z);
      if (dB < bestDist) {
        bestDist = dB;
        bestIdx = i;
        bestFlip = true;
      }
    }
    if (bestIdx < 0) break;
    const chosen = segments[bestIdx]!;
    chosen.used = true;
    const startPt = bestFlip ? chosen.b : chosen.a;
    const endPt = bestFlip ? chosen.a : chosen.b;
    // Average the seam slightly if close; otherwise keep startPt.
    if (bestDist < 0.08) {
      ordered.push({
        x: (tail.x + startPt.x) * 0.5,
        z: (tail.z + startPt.z) * 0.5,
      });
    } else {
      ordered.push({ ...tail });
      ordered.push({ ...startPt });
    }
    tail = { ...endPt };
  }

  // Close the seam between tail and ordered[0] if not already snapped.
  if (ordered.length > 0) {
    const first = ordered[0]!;
    const closeDist = Math.hypot(tail.x - first.x, tail.z - first.z);
    if (closeDist < 0.08) {
      ordered[0] = {
        x: (tail.x + first.x) * 0.5,
        z: (tail.z + first.z) * 0.5,
      };
    } else {
      ordered.push(tail);
    }
  }

  // Deduplicate consecutive near-identical points.
  const deduped: Point2D[] = [];
  for (const p of ordered) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.z - prev.z) > 0.03) {
      deduped.push(p);
    }
  }
  if (deduped.length >= 2) {
    const first = deduped[0]!;
    const last = deduped[deduped.length - 1]!;
    if (Math.hypot(first.x - last.x, first.z - last.z) <= 0.03) {
      deduped.pop();
    }
  }

  return deduped.length >= 3 ? deduped : [];
}

/**
 * Look-down pitch in degrees: `0` at the horizon, `+90` straight down at the floor, `-90` up.
 */
export function headLookDownDeg(headForward: Vec3): number {
  return Math.asin(clamp(-headForward.y, -1, 1)) * (180 / Math.PI);
}

/**
 * Look-down reorient activation factor in `[0, 1]`.
 * Smoothly ramps from `0` to `1` as the user looks down past `angleDeg` below horizontal.
 */
export function computeLookDownFactor(
  headForward: Vec3,
  enabled: boolean,
  angleDeg: number,
  fadeBandDeg: number,
): number {
  if (!enabled) return 0;
  const downDeg = headLookDownDeg(headForward);
  const half = Math.max(1, fadeBandDeg * 0.5);
  return smoothstep(angleDeg - half, angleDeg + half, downDeg);
}

/**
 * Look-up ceiling reorient activation factor in `[0, 1]`.
 * Smoothly ramps from `0` to `1` as the user looks up past `angleDeg` above horizontal.
 */
export function computeLookUpFactor(
  headForward: Vec3,
  enabled: boolean,
  angleDeg: number,
  fadeBandDeg: number,
): number {
  if (!enabled) return 0;
  const upDeg = -headLookDownDeg(headForward);
  const half = Math.max(1, fadeBandDeg * 0.5);
  return smoothstep(angleDeg - half, angleDeg + half, upDeg);
}

/**
 * Altitude visibility factor in `[0, 1]`.
 * `threshold` is the point where the boundary is **fully hidden (`0`)**:
 * - `mode === "below"`: fully hidden for `headY <= threshold`, fades in over `[threshold, threshold + fadeBand]`.
 * - `mode === "above"`: fully hidden for `headY >= threshold`, fades in over `[threshold - fadeBand, threshold]`.
 */
export function computeAltitudeFactor(
  headY: number,
  enabled: boolean,
  mode: AltitudeMode,
  threshold: number,
  fadeBand: number,
): number {
  if (!enabled) return 1;
  const band = Math.max(0.01, fadeBand);
  if (mode === "below") {
    return smoothstep(threshold, threshold + band, headY);
  }
  return 1 - smoothstep(threshold - band, threshold, headY);
}

/**
 * Compute per-vertex alpha in `[0, 1]` for a point on the floor boundary ribbon.
 *
 * When `config.floorEffect === "peripheral"`:
 * - Computes the angle between the user's forward gaze direction and the direction from the head
 *   to this floor point.
 * - Inside `gazeFilterAngleDeg`, alpha drops to `gazeFilterCenterOpacity` (default 0), so the
 *   floor line stays out of the middle of your vision and only appears in your peripheries.
 * - As the user (head or hands) approaches within `gazeOverrideDistance` of the boundary line,
 *   the center filter smoothly turns off so the boundary becomes clearly visible right in front
 *   of you!
 */
export function computeFloorVertexAlpha(
  vx: number,
  vy: number,
  vz: number,
  arcDist: number,
  headPos: Vec3,
  headForward: Vec3,
  minDistToBoundary: number,
  minDistToVertex: number,
  config: BoundaryConfig,
  timeSec: number,
  closeOverrideWeight = 1,
): number {
  let baseAlpha = config.floorOpacity;

  // If floorAlwaysShow is off, gate by proximity to boundary.
  if (!config.floorAlwaysShow) {
    const proxFade = 1 -
      smoothstep(config.floorProximityDistance * 0.35, config.floorProximityDistance, minDistToBoundary);
    baseAlpha *= proxFade;
    if (baseAlpha <= 0.001) return 0;
  }

  switch (config.floorEffect) {
    case "solid":
      return clamp(baseAlpha, 0, 1);

    case "peripheral": {
      // Measure horizontal side-angle from the head's vertical center plane (yaw-only, so
      // pitching up/down never changes the cutout). Using a small height-independent floor
      // depth (`hypot(fwd, 0.45)`) keeps the floor right under your lap/hands (`fwd ≈ 0`,
      // small `side`) cleanly cut out without letting standing height (`1.6m+`) push the
      // side peripheries too far out when standing in the middle of the room.
      const fx = headForward.x;
      const fz = headForward.z;
      const fLen = Math.hypot(fx, fz);
      const tx = vx - headPos.x;
      const tz = vz - headPos.z;
      let gazeKeep = 1;
      if (fLen > 0.05) {
        const invF = 1 / fLen;
        const nfx = fx * invF;
        const nfz = fz * invF;
        // Horizontal right vector perpendicular to horizontal forward (right-handed Y-up)
        const nrx = -nfz;
        const nrz = nfx;
        const fwd = tx * nfx + tz * nfz;
        const side = Math.abs(tx * nrx + tz * nrz);
        const centerDist = Math.hypot(fwd, 0.45);
        const angleDeg = Math.atan2(side, centerDist) * (180 / Math.PI);
        const inner = config.gazeFilterAngleDeg;
        const outer = inner + Math.max(0.5, config.gazeFilterSoftnessDeg);
        const peripheralT = smoothstep(inner, outer, angleDeg);
        gazeKeep = config.gazeFilterCenterOpacity +
          (1 - config.gazeFilterCenterOpacity) * peripheralT;
      }

      // Close-range override: only reveal the portion of the floor line that you are actually close to
      // (using per-vertex distance rather than global minDistToBoundary, so standing/sitting near one
      // edge does not defeat the gaze filter on the far side of the room).
      // Never extend the floor line into center vision before the walls start showing up.
      let overrideStart = config.gazeOverrideDistance + config.gazeOverrideBlend;
      let overrideEnd = Math.max(0, config.gazeOverrideDistance - config.gazeOverrideBlend * 0.5);
      if (config.wallEnabled && !config.wallAlwaysShow) {
        overrideStart = Math.min(overrideStart, config.wallFadeDistance);
        overrideEnd = Math.min(overrideEnd, config.wallFullDistance, Math.max(0, overrideStart - 0.02));
      }
      const closeOverride =
        (1 - smoothstep(overrideEnd, overrideStart, minDistToVertex)) * clamp(closeOverrideWeight, 0, 1);
      const combined = gazeKeep + (1 - gazeKeep) * closeOverride;
      return clamp(baseAlpha * combined, 0, 1);
    }

    case "proximity": {
      // Subtle ambient floor outline that brightens dramatically near the user.
      const near = 1 - smoothstep(0.15, config.floorProximityDistance, minDistToVertex);
      return clamp(baseAlpha * (0.14 + 0.86 * near), 0, 1);
    }

    case "pulse": {
      const wave = 0.5 + 0.5 * Math.sin(timeSec * 2.2 - arcDist * 2.5);
      return clamp(baseAlpha * (0.35 + 0.65 * wave), 0, 1);
    }

    case "dashed": {
      const dashPeriod = 0.24;
      const phase = ((arcDist % dashPeriod) + dashPeriod) % dashPeriod;
      const dash = phase < dashPeriod * 0.55 ? 1.0 : 0.08;
      return clamp(baseAlpha * dash, 0, 1);
    }
  }
}

/**
 * Compute per-vertex alpha in `[0, 1]` for a point on the vertical boundary wall.
 * `heightFrac` is `0` at the floor and `1` at the top of the wall.
 *
 * - `wallTriggerMode === "all"` (default): approaching ANY edge fades in all walls together.
 * - `wallTriggerMode === "local"`: only illuminates the wall region near your head/hands.
 */
export function computeWallVertexAlpha(
  vx: number,
  vy: number,
  vz: number,
  heightFrac: number,
  minBoundaryDist: number,
  proxPoints: readonly Vec3[],
  config: BoundaryConfig,
): number {
  if (!config.wallEnabled) return 0;

  // Soft vertical edge feather near the top of the wall so it doesn't end in a harsh razor line.
  const topFade = 1 - smoothstep(0.72, 1.0, heightFrac);

  if (config.wallAlwaysShow) {
    return clamp(config.wallOpacity * topFade, 0, 1);
  }

  let dist = minBoundaryDist;
  if (config.wallTriggerMode === "local") {
    let best3dDist = Infinity;
    for (const p of proxPoints) {
      const d3 = Math.hypot(vx - p.x, vy - p.y, vz - p.z);
      if (d3 < best3dDist) best3dDist = d3;
    }
    dist = best3dDist;
  }

  const prox = 1 - smoothstep(config.wallFullDistance, config.wallFadeDistance, dist);
  if (prox <= 0.001) return 0;

  return clamp(config.wallOpacity * prox * topFade, 0, 1);
}

export type SubdividedPoint = {
  x: number;
  z: number;
  arcDist: number;
  /** Outward/normal direction perpendicular to the edge in XZ (unit length). */
  nx: number;
  nz: number;
};

/**
 * Subdivide every edge of a closed polygon into segments of at most `maxStep` meters,
 * returning ordered edge samples per edge so ribbons and walls have smooth per-vertex shading.
 */
export function subdividePolygonEdges(
  points: readonly Point2D[],
  maxStep = 0.1,
): Array<{ samples: SubdividedPoint[]; length: number }> {
  const edges: Array<{ samples: SubdividedPoint[]; length: number }> = [];
  if (points.length < 3) return edges;

  let arc = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 1e-4) continue;

    const steps = Math.max(1, Math.ceil(len / maxStep));
    const nx = -dz / len;
    const nz = dx / len;
    const samples: SubdividedPoint[] = [];

    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      samples.push({
        x: a.x + dx * t,
        z: a.z + dz * t,
        arcDist: arc + len * t,
        nx,
        nz,
      });
    }
    arc += len;
    edges.push({ samples, length: len });
  }
  return edges;
}
