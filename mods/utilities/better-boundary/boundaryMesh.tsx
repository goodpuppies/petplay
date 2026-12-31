import React, { useEffect, useMemo, useRef } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame, useThree } from "@react-three/fiber/webgpu";
import { useXRStore } from "@react-three/xr";
import { headsetIsWireless } from "@petplay/classes/headsetConnection.ts";
import { readAllTrackedDevicePositions } from "@petplay/classes/webxrhost.ts";
import { invertRigid, multiply, playspaceFrame } from "@petplay/classes/playspaceFrame.ts";
import {
  computeAltitudeFactor,
  computeFloorVertexAlpha,
  computeLookDownFactor,
  computeLookUpFactor,
  computeWallVertexAlpha,
  distanceToPolygonEdges,
  headLookDownDeg,
  pointInPolygon,
  polygonCentroid,
  smoothstep,
  subdividePolygonEdges,
  type Vec3,
} from "./geometry.ts";
import { type BoundaryConfig, boundaryIsOn, type Point2D, type WallStyle } from "./types.ts";

const WALL_VERTICAL_STEPS = 6;
const GRID_SPACING_M = 0.42;
const BAR_SPACING_M = 0.24;
const RIBBON_HALF_W = 0.011;

const _headPos = new THREE.Vector3();
const _headQuat = new THREE.Quaternion();
const _headForward = new THREE.Vector3();
const _handPos = new THREE.Vector3();
const _floorColor = new THREE.Color();
const _wallColor = new THREE.Color();
const _savedToPetplay = new Float32Array(16);
const _petplayToSaved = new Float32Array(16);
const _savedToPetplayMat = new THREE.Matrix4();
const _petplayToSavedMat = new THREE.Matrix4();
const _tmpVec = new THREE.Vector3();

/**
 * Computes `savedAnchor -> currentPlayspaceFrame`, kept on the current floor, and its inverse.
 * Returns `true` if nontrivial.
 */
export function computeBoundaryFrameTransform(
  anchorToRaw: readonly number[] | null,
  outSavedToPetplay: THREE.Matrix4,
  outPetplayToSaved: THREE.Matrix4,
): boolean {
  if (!playspaceFrame.active || !anchorToRaw || anchorToRaw.length !== 16) {
    outSavedToPetplay.identity();
    outPetplayToSaved.identity();
    return false;
  }
  multiply(playspaceFrame.rawToPetplay, anchorToRaw, _savedToPetplay);
  // The anchor holds the outline's place in the room, not its height: PetPlay's y = 0 is the current
  // floor (Space Move leaves it alone, a floor fix re-anchors it), so the boundary stands on that.
  _savedToPetplay[13] = 0;
  invertRigid(_savedToPetplay, _petplayToSaved);
  outSavedToPetplay.fromArray(_savedToPetplay);
  outPetplayToSaved.fromArray(_petplayToSaved);
  return true;
}

export type LiveTelemetry = {
  headX: number;
  headY: number;
  headZ: number;
  lookDownDeg: number;
  headYawDeg: number;
  trackedDeviceCount: number;
};

type FloorBuild = {
  geometry: THREE.BufferGeometry;
  sampleCoords: Float32Array; // [x, y, z, arcDist] per vertex
  vertexCount: number;
};

type WallBuild = {
  geometry: THREE.BufferGeometry;
  sampleCoords: Float32Array; // [x, y, z, heightFrac] per vertex
  /** Per-vertex alpha scale (e.g. 1.0 for grid lines, 0.14 for backing sheet). */
  alphaWeights: Float32Array;
  vertexCount: number;
};

function buildFloorGeometry(
  points: readonly Point2D[],
  floorY: number,
  width: number,
): FloorBuild {
  const edges = subdividePolygonEdges(points, 0.1);
  const hw = width * 0.5;

  let totalVerts = 0;
  let totalIndices = 0;
  for (const e of edges) {
    const n = e.samples.length;
    totalVerts += n * 2;
    totalIndices += (n - 1) * 12; // double-sided so Raylib backface culling never hides it
  }

  const positions = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 4);
  const sampleCoords = new Float32Array(totalVerts * 4);
  const indices = new Uint16Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;

  for (const e of edges) {
    const baseV = vOffset;
    for (let s = 0; s < e.samples.length; s++) {
      const sp = e.samples[s]!;
      const leftX = sp.x + sp.nx * hw;
      const leftZ = sp.z + sp.nz * hw;
      const rightX = sp.x - sp.nx * hw;
      const rightZ = sp.z - sp.nz * hw;

      const v0 = vOffset++;
      positions[v0 * 3] = leftX;
      positions[v0 * 3 + 1] = floorY;
      positions[v0 * 3 + 2] = leftZ;
      sampleCoords[v0 * 4] = sp.x;
      sampleCoords[v0 * 4 + 1] = floorY;
      sampleCoords[v0 * 4 + 2] = sp.z;
      sampleCoords[v0 * 4 + 3] = sp.arcDist;
      colors[v0 * 4] = 1;
      colors[v0 * 4 + 1] = 1;
      colors[v0 * 4 + 2] = 1;
      colors[v0 * 4 + 3] = 1;

      const v1 = vOffset++;
      positions[v1 * 3] = rightX;
      positions[v1 * 3 + 1] = floorY;
      positions[v1 * 3 + 2] = rightZ;
      sampleCoords[v1 * 4] = sp.x;
      sampleCoords[v1 * 4 + 1] = floorY;
      sampleCoords[v1 * 4 + 2] = sp.z;
      sampleCoords[v1 * 4 + 3] = sp.arcDist;
      colors[v1 * 4] = 1;
      colors[v1 * 4 + 1] = 1;
      colors[v1 * 4 + 2] = 1;
      colors[v1 * 4 + 3] = 1;

      if (s > 0) {
        const prev = baseV + (s - 1) * 2;
        const curr = baseV + s * 2;
        // Front winding
        indices[iOffset++] = prev;
        indices[iOffset++] = prev + 1;
        indices[iOffset++] = curr;
        indices[iOffset++] = curr;
        indices[iOffset++] = prev + 1;
        indices[iOffset++] = curr + 1;
        // Back winding
        indices[iOffset++] = prev;
        indices[iOffset++] = curr;
        indices[iOffset++] = prev + 1;
        indices[iOffset++] = curr;
        indices[iOffset++] = curr + 1;
        indices[iOffset++] = prev + 1;
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 4));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  return { geometry, sampleCoords, vertexCount: totalVerts };
}

/**
 * Pure-geometry wall builder (no DataTexture dependency, double-sided triangles so Raylib's
 * backface culling never hides walls from inside or outside).
 */
function buildWallGeometry(
  points: readonly Point2D[],
  floorY: number,
  wallHeight: number,
  style: WallStyle,
): WallBuild {
  const posList: number[] = [];
  const sampleList: number[] = [];
  const weightList: number[] = [];
  const idxList: number[] = [];

  const pushQuad = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    dx: number,
    dy: number,
    dz: number,
    weight: number,
  ) => {
    const base = posList.length / 3;
    const pts = [
      [ax, ay, az],
      [bx, by, bz],
      [cx, cy, cz],
      [dx, dy, dz],
    ] as const;
    for (const [px, py, pz] of pts) {
      posList.push(px, py, pz);
      const hf = Math.min(1, Math.max(0, (py - floorY) / Math.max(0.01, wallHeight)));
      sampleList.push(px, py, pz, hf);
      weightList.push(weight);
    }
    idxList.push(
      base,
      base + 1,
      base + 2,
      base,
      base + 2,
      base + 3,
      base,
      base + 2,
      base + 1,
      base,
      base + 3,
      base + 2,
    );
  };

  const addWallLine = (
    ox: number,
    oz: number,
    tx: number,
    tz: number,
    s0: number,
    y0: number,
    s1: number,
    y1: number,
    halfW: number,
    weight: number,
  ) => {
    const ds = s1 - s0;
    const dy = y1 - y0;
    const len = Math.hypot(ds, dy);
    if (len < 1e-4) return;
    const ps = (-dy / len) * halfW;
    const py = (ds / len) * halfW;

    const segs = Math.max(1, Math.ceil(len / 0.25));
    for (let k = 0; k < segs; k++) {
      const t0 = k / segs;
      const t1 = (k + 1) / segs;
      const cs0 = s0 + ds * t0;
      const cy0 = floorY + y0 + dy * t0;
      const cs1 = s0 + ds * t1;
      const cy1 = floorY + y0 + dy * t1;

      const s0a = cs0 - ps;
      const s0b = cs0 + ps;
      const s1a = cs1 - ps;
      const s1b = cs1 + ps;

      pushQuad(
        ox + tx * s0a,
        cy0 - py,
        oz + tz * s0a,
        ox + tx * s1a,
        cy1 - py,
        oz + tz * s1a,
        ox + tx * s1b,
        cy1 + py,
        oz + tz * s1b,
        ox + tx * s0b,
        cy0 + py,
        oz + tz * s0b,
        weight,
      );
    }
  };

  if (style === "solid" || style === "grid") {
    const sheetWeight = style === "solid" ? 0.55 : 0.14;
    const edges = subdividePolygonEdges(points, 0.22);
    const rows = WALL_VERTICAL_STEPS + 1;
    for (const e of edges) {
      const baseV = posList.length / 3;
      const cols = e.samples.length;
      for (let c = 0; c < cols; c++) {
        const sp = e.samples[c]!;
        for (let r = 0; r < rows; r++) {
          const hf = r / WALL_VERTICAL_STEPS;
          const y = floorY + hf * wallHeight;
          posList.push(sp.x, y, sp.z);
          sampleList.push(sp.x, y, sp.z, hf);
          weightList.push(sheetWeight);
        }
        if (c > 0) {
          for (let r = 0; r < WALL_VERTICAL_STEPS; r++) {
            const a = baseV + (c - 1) * rows + r;
            const b = baseV + (c - 1) * rows + r + 1;
            const d = baseV + c * rows + r;
            const f = baseV + c * rows + r + 1;
            idxList.push(a, d, b, b, d, f, a, b, d, b, f, d);
          }
        }
      }
    }
  }

  if (style !== "solid") {
    for (let i = 0; i < points.length; i++) {
      const a = points[i]!;
      const b = points[(i + 1) % points.length]!;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 1e-4) continue;
      const tx = dx / edgeLen;
      const tz = dz / edgeLen;

      if (style === "grid") {
        for (let y = GRID_SPACING_M; y <= wallHeight + 0.01; y += GRID_SPACING_M) {
          const yc = Math.min(wallHeight, y);
          addWallLine(a.x, a.z, tx, tz, 0, yc, edgeLen, yc, RIBBON_HALF_W, 1.0);
        }
        const vCount = Math.max(1, Math.round(edgeLen / GRID_SPACING_M));
        for (let k = 0; k < vCount; k++) {
          const s = (k / vCount) * edgeLen;
          addWallLine(a.x, a.z, tx, tz, s, 0, s, wallHeight, RIBBON_HALF_W, 1.0);
        }
      } else if (style === "bars") {
        for (let y = BAR_SPACING_M * 0.5; y <= wallHeight; y += BAR_SPACING_M) {
          addWallLine(a.x, a.z, tx, tz, 0, y, edgeLen, y, RIBBON_HALF_W * 1.35, 1.0);
        }
        addWallLine(a.x, a.z, tx, tz, 0, 0, 0, wallHeight, RIBBON_HALF_W * 1.1, 0.85);
      } else if (style === "hex") {
        const step = 0.44;
        for (let c = -edgeLen; c <= wallHeight; c += step) {
          const sMin = Math.max(0, -c);
          const sMax = Math.min(edgeLen, wallHeight - c);
          if (sMax - sMin > 0.03) {
            addWallLine(a.x, a.z, tx, tz, sMin, sMin + c, sMax, sMax + c, RIBBON_HALF_W, 1.0);
          }
        }
        for (let c = 0; c <= edgeLen + wallHeight; c += step) {
          const sMin = Math.max(0, c - wallHeight);
          const sMax = Math.min(edgeLen, c);
          if (sMax - sMin > 0.03) {
            addWallLine(a.x, a.z, tx, tz, sMin, c - sMin, sMax, c - sMax, RIBBON_HALF_W, 1.0);
          }
        }
      }
    }
  }

  const vertexCount = posList.length / 3;
  const positions = new Float32Array(posList);
  const colors = new Float32Array(vertexCount * 4);
  const sampleCoords = new Float32Array(sampleList);
  const alphaWeights = new Float32Array(weightList);
  const indices = vertexCount <= 65535 ? new Uint16Array(idxList) : new Uint32Array(idxList);

  for (let v = 0; v < vertexCount; v++) {
    colors[v * 4] = 1;
    colors[v * 4 + 1] = 1;
    colors[v * 4 + 2] = 1;
    colors[v * 4 + 3] = 0;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 4));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  return { geometry, sampleCoords, alphaWeights, vertexCount };
}

/**
 * Builds a crisp, double-sided floor/ceiling compass at local `(0, 0, 0)` pointing along `-Z`
 * with a 4-component RGBA `color` attribute so it uses the exact same `vertexColors` path
 * as the floor and walls in PetPlay's Raylib renderer.
 */
function buildOriginCompassGeometry(): { geometry: THREE.BufferGeometry; vertexCount: number } {
  const pos: number[] = [];
  const idx: number[] = [];

  const pushTri = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number) => {
    const base = pos.length / 3;
    pos.push(ax, 0, az, bx, 0, bz, cx, 0, cz);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 1);
  };

  const pushRect = (x0: number, z0: number, x1: number, z1: number) => {
    pushTri(x0, z0, x1, z0, x1, z1);
    pushTri(x0, z0, x1, z1, x0, z1);
  };

  const pushRing = (rIn: number, rOut: number, segs: number) => {
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);
      pushTri(c0 * rIn, s0 * rIn, c0 * rOut, s0 * rOut, c1 * rOut, s1 * rOut);
      pushTri(c0 * rIn, s0 * rIn, c1 * rOut, s1 * rOut, c1 * rIn, s1 * rIn);
    }
  };

  // Outer compass ring
  pushRing(0.14, 0.175, 36);
  // Inner origin dot
  pushRing(0.0, 0.05, 20);
  // Subtle left / right / back orientation ticks
  pushRect(-0.23, -0.011, -0.175, 0.011);
  pushRect(0.175, -0.011, 0.23, 0.011);
  pushRect(-0.011, 0.175, 0.011, 0.23);
  // Bold forward arrow shaft pointing along -Z
  pushRect(-0.022, -0.34, 0.022, -0.165);
  // Bold forward arrowhead pointing along -Z
  pushTri(0, -0.52, -0.105, -0.32, 0.105, -0.32);

  const vertexCount = pos.length / 3;
  const colors = new Float32Array(vertexCount * 4);
  for (let v = 0; v < vertexCount; v++) {
    colors[v * 4] = 1;
    colors[v * 4 + 1] = 1;
    colors[v * 4 + 2] = 1;
    colors[v * 4 + 3] = 1;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(pos), 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 4));
  geometry.setIndex(new THREE.BufferAttribute(new Uint16Array(idx), 1));
  return { geometry, vertexCount };
}

function setUniformVertexColor(
  geometry: THREE.BufferGeometry,
  vertexCount: number,
  color: THREE.Color,
  alpha: number,
): void {
  const colorAttr = geometry.getAttribute("color") as THREE.BufferAttribute;
  const arr = colorAttr.array as Float32Array;
  for (let v = 0; v < vertexCount; v++) {
    const o = v * 4;
    arr[o] = color.r;
    arr[o + 1] = color.g;
    arr[o + 2] = color.b;
    arr[o + 3] = alpha;
  }
  colorAttr.needsUpdate = true;
}

export function BoundaryMesh({
  config,
  editMode,
  telemetryRef,
}: {
  config: BoundaryConfig;
  editMode: boolean;
  telemetryRef: React.MutableRefObject<LiveTelemetry>;
}) {
  const camera = useThree((s) => s.camera);
  const renderer = useThree((s) => s.renderer);
  const xrStore = useXRStore();

  const rootGroupRef = useRef<THREE.Group>(null);
  const floorMeshRef = useRef<THREE.Mesh>(null);
  const wallMeshRef = useRef<THREE.Mesh>(null);
  const originMeshRef = useRef<THREE.Mesh>(null);
  const ceilingMeshRef = useRef<THREE.Mesh>(null);
  const ceilingOriginMeshRef = useRef<THREE.Mesh>(null);

  const floorBuild = useMemo(
    () => buildFloorGeometry(config.points, config.floorY, config.floorWidth),
    [config.points, config.floorY, config.floorWidth],
  );
  useEffect(() => () => floorBuild.geometry.dispose(), [floorBuild]);

  const ceilingBuild = useMemo(
    () => buildFloorGeometry(config.points, config.reorientLookUpHeight, config.floorWidth),
    [config.points, config.reorientLookUpHeight, config.floorWidth],
  );
  useEffect(() => () => ceilingBuild.geometry.dispose(), [ceilingBuild]);

  const wallBuild = useMemo(
    () => buildWallGeometry(config.points, config.floorY, config.wallHeight, config.wallStyle),
    [config.points, config.floorY, config.wallHeight, config.wallStyle],
  );
  useEffect(() => () => wallBuild.geometry.dispose(), [wallBuild]);

  const originBuild = useMemo(() => buildOriginCompassGeometry(), []);
  useEffect(() => () => originBuild.geometry.dispose(), [originBuild]);

  const ceilingOriginBuild = useMemo(() => buildOriginCompassGeometry(), []);
  useEffect(() => () => ceilingOriginBuild.geometry.dispose(), [ceilingOriginBuild]);

  const centroid = useMemo(() => polygonCentroid(config.points), [config.points]);
  const originX = config.originUsePlayspaceCenter ? centroid.x : config.originX;
  const originZ = config.originUsePlayspaceCenter ? centroid.z : config.originZ;
  const originYawRad = (config.originForwardYawDeg * Math.PI) / 180;

  useFrame(() => {
    const floorMesh = floorMeshRef.current;
    const wallMesh = wallMeshRef.current;
    const originMesh = originMeshRef.current;
    const ceilingMesh = ceilingMeshRef.current;
    const ceilingOriginMesh = ceilingOriginMeshRef.current;

    if (!editMode && !boundaryIsOn(config, headsetIsWireless())) {
      if (floorMesh) floorMesh.visible = false;
      if (wallMesh) wallMesh.visible = false;
      if (originMesh) originMesh.visible = false;
      if (ceilingMesh) ceilingMesh.visible = false;
      if (ceilingOriginMesh) ceilingOriginMesh.visible = false;
      return;
    }

    // Sync the boundary group's world transform so saved points stay locked to raw tracking space
    // even if `playspaceFrame` was re-anchored during a reload or restart while space-moved.
    const hasTransform = computeBoundaryFrameTransform(
      config.anchorToRaw,
      _savedToPetplayMat,
      _petplayToSavedMat,
    );
    if (rootGroupRef.current) {
      rootGroupRef.current.matrixAutoUpdate = false;
      rootGroupRef.current.matrix.copy(_savedToPetplayMat);
      rootGroupRef.current.matrixWorldNeedsUpdate = true;
    }

    // Read live head pose in PetPlay's frame, then convert into the boundary's physical room frame.
    const xr = (renderer as unknown as {
      xr?: { getCamera?: (cam: THREE.Camera) => THREE.Camera };
    }).xr;
    const head = Deno.args.includes("--desktop")
      ? camera
      : xr?.getCamera?.(camera as unknown as THREE.Camera) ?? camera;
    head.updateWorldMatrix(true, false);
    head.getWorldPosition(_headPos);
    head.getWorldQuaternion(_headQuat);
    _headForward.set(0, 0, -1).applyQuaternion(_headQuat).normalize();
    if (hasTransform) {
      _headPos.applyMatrix4(_petplayToSavedMat);
      _headForward.transformDirection(_petplayToSavedMat).normalize();
    }

    const headVec: Vec3 = { x: _headPos.x, y: _headPos.y, z: _headPos.z };
    const forwardVec: Vec3 = { x: _headForward.x, y: _headForward.y, z: _headForward.z };

    // Gather proximity points from ALL tracked OpenVR devices (HMD + controllers + generic trackers)
    // when wallTrackHands (Track All Devices) is enabled.
    const proxPoints: Vec3[] = [headVec];
    if (config.wallTrackHands) {
      const openVrDevices = readAllTrackedDevicePositions();
      if (openVrDevices.length > 0) {
        for (let i = 0; i < openVrDevices.length; i++) {
          const d = openVrDevices[i]!;
          if (d.deviceClass === "hmd") continue; // already included via headVec
          if (hasTransform) {
            _tmpVec.set(d.x, d.y, d.z).applyMatrix4(_petplayToSavedMat);
            proxPoints.push({ x: _tmpVec.x, y: _tmpVec.y, z: _tmpVec.z });
          } else {
            proxPoints.push({ x: d.x, y: d.y, z: d.z });
          }
        }
      } else {
        // Fallback (e.g. desktop / non-OpenVR): use XR input sources.
        const states = xrStore.getState().inputSourceStates;
        for (let i = 0; i < states.length; i++) {
          const obj = (states[i] as { object?: THREE.Object3D }).object;
          if (obj) {
            obj.getWorldPosition(_handPos);
            if (
              Number.isFinite(_handPos.x) &&
              Number.isFinite(_handPos.y) &&
              Number.isFinite(_handPos.z) &&
              (_handPos.x !== 0 || _handPos.y !== 0 || _handPos.z !== 0)
            ) {
              if (hasTransform) _handPos.applyMatrix4(_petplayToSavedMat);
              proxPoints.push({ x: _handPos.x, y: _handPos.y, z: _handPos.z });
            }
          }
        }
      }
    }

    const downDeg = headLookDownDeg(forwardVec);
    // Horizontal yaw in degrees where 0 = -Z (SteamVR forward), right-handed Y-up.
    const headYawDeg = ((Math.atan2(-forwardVec.x, -forwardVec.z) * 180) / Math.PI + 360) % 360;

    telemetryRef.current.headX = _headPos.x;
    telemetryRef.current.headY = _headPos.y;
    telemetryRef.current.headZ = _headPos.z;
    telemetryRef.current.lookDownDeg = downDeg;
    telemetryRef.current.headYawDeg = headYawDeg;
    telemetryRef.current.trackedDeviceCount = proxPoints.length;

    // Look-down & Look-up Reorient factors in [0, 1].
    const lookDownFactor = computeLookDownFactor(
      forwardVec,
      config.reorientEnabled,
      config.reorientLookDownAngleDeg,
      config.reorientFadeBandDeg,
    );
    const lookUpFactor = computeLookUpFactor(
      forwardVec,
      config.reorientLookUpEnabled,
      config.reorientLookUpAngleDeg,
      config.reorientFadeBandDeg,
    );
    // Altitude hiding multiplier (bypassed while in edit mode; never hides floor when floorAlwaysShow is on).
    const altitudeAlpha = editMode ? 1 : computeAltitudeFactor(
      _headPos.y,
      config.altitudeHideEnabled,
      config.altitudeMode,
      config.altitudeThreshold,
      config.altitudeFadeBand,
    );
    const floorAltitudeAlpha = config.floorAlwaysShow ? 1 : altitudeAlpha;
    const headInsidePlayspace = pointInPolygon(_headPos.x, _headPos.z, config.points);
    // Only let close-range proximity or look-down reorient override the peripheral cutout when
    // the user is inside the playspace and above altitude hide — so sitting outside the boundary
    // (or looking down at the near edge from outside) keeps the cutout on both edges.
    const closeOverrideWeight = headInsidePlayspace ? altitudeAlpha : 0;
    const floorReorientOverride = config.reorientOverrideFloorEffect
      ? lookDownFactor * altitudeAlpha * (headInsidePlayspace ? 1 : 0)
      : 0;
    const wallReorientOverride = config.reorientShowWalls ? lookDownFactor : 0;

    // Minimum horizontal distance from ANY tracked device to the boundary perimeter.
    let minBoundaryDist = Infinity;
    for (let i = 0; i < proxPoints.length; i++) {
      const p = proxPoints[i]!;
      const d = distanceToPolygonEdges(p.x, p.z, config.points);
      if (d < minBoundaryDist) minBoundaryDist = d;
    }

    const timeSec = performance.now() * 0.001;

    // --- Update Floor Ribbon ---
    if (floorMesh) {
      if (!config.floorEnabled && !editMode && floorReorientOverride <= 0.004) {
        floorMesh.visible = false;
      } else {
        _floorColor.set(config.floorColor);
        const colorAttr = floorBuild.geometry.getAttribute("color") as THREE.BufferAttribute;
        const arr = colorAttr.array as Float32Array;
        const coords = floorBuild.sampleCoords;
        let maxAlpha = 0;

        for (let v = 0; v < floorBuild.vertexCount; v++) {
          const sx = coords[v * 4]!;
          const sy = coords[v * 4 + 1]!;
          const sz = coords[v * 4 + 2]!;
          const arcDist = coords[v * 4 + 3]!;

          let a: number;
          if (editMode) {
            a = Math.max(0.85, config.floorOpacity);
          } else {
            let minVDist = Infinity;
            for (let p = 0; p < proxPoints.length; p++) {
              const pt = proxPoints[p]!;
              const d = Math.hypot(sx - pt.x, sz - pt.z);
              if (d < minVDist) minVDist = d;
            }
            const normalA = config.floorEnabled
              ? computeFloorVertexAlpha(
                sx,
                sy,
                sz,
                arcDist,
                headVec,
                forwardVec,
                minBoundaryDist,
                minVDist,
                config,
                timeSec,
                closeOverrideWeight,
              ) * floorAltitudeAlpha
              : 0;
            // Looking down overrides the floor effect and reveals the entire floor boundary!
            a = normalA + (config.floorOpacity - normalA) * floorReorientOverride;
          }

          if (a > maxAlpha) maxAlpha = a;
          const o = v * 4;
          arr[o] = _floorColor.r;
          arr[o + 1] = _floorColor.g;
          arr[o + 2] = _floorColor.b;
          arr[o + 3] = a;
        }

        floorMesh.visible = maxAlpha > 0.004;
        if (floorMesh.visible) {
          colorAttr.needsUpdate = true;
        }
      }
    }

    // --- Update Walls ---
    if (wallMesh) {
      if ((!config.wallEnabled || altitudeAlpha <= 0.002) && !editMode) {
        wallMesh.visible = false;
      } else {
        _wallColor.set(config.wallColor);
        const colorAttr = wallBuild.geometry.getAttribute("color") as THREE.BufferAttribute;
        const arr = colorAttr.array as Float32Array;
        const coords = wallBuild.sampleCoords;
        const weights = wallBuild.alphaWeights;
        let maxAlpha = 0;

        for (let v = 0; v < wallBuild.vertexCount; v++) {
          const sx = coords[v * 4]!;
          const sy = coords[v * 4 + 1]!;
          const sz = coords[v * 4 + 2]!;
          const hf = coords[v * 4 + 3]!;

          let baseA: number;
          if (editMode) {
            baseA = 0.42 * (1 - hf * 0.65);
          } else {
            const proxA =
              computeWallVertexAlpha(sx, sy, sz, hf, minBoundaryDist, proxPoints, config) *
              altitudeAlpha;
            const topFade = 1 - smoothstep(0.72, 1.0, hf);
            const reorientA = config.wallOpacity * wallReorientOverride * topFade * altitudeAlpha;
            baseA = Math.max(proxA, reorientA);
          }
          const a = baseA * weights[v]!;

          if (a > maxAlpha) maxAlpha = a;
          const o = v * 4;
          arr[o] = _wallColor.r;
          arr[o + 1] = _wallColor.g;
          arr[o + 2] = _wallColor.b;
          arr[o + 3] = a;
        }

        wallMesh.visible = maxAlpha > 0.004;
        if (wallMesh.visible) {
          colorAttr.needsUpdate = true;
        }
      }
    }

    // --- Directional Room Origin Compass (Floor) ---
    // Only shown when toggled on in the Floor tab (`originAlwaysShow`), when looking down
    // above the altitude threshold (`reorientShowOrigin`), or while in VR Edit Mode.
    if (originMesh) {
      const originFactor = Math.max(
        editMode ? 0.9 : 0,
        config.originAlwaysShow ? 0.9 : 0,
        config.reorientShowOrigin ? lookDownFactor * altitudeAlpha : 0,
      );
      const originAlpha = Math.min(1, config.floorOpacity * originFactor);
      originMesh.visible = originAlpha > 0.008;
      if (originMesh.visible) {
        _floorColor.set(config.floorColor);
        setUniformVertexColor(originBuild.geometry, originBuild.vertexCount, _floorColor, originAlpha);
      }
    }

    // --- Look-Up Ceiling Boundary & Ceiling Origin Compass ---
    if (ceilingMesh) {
      const ceilingAlpha = editMode
        ? 0
        : Math.min(1, config.floorOpacity * lookUpFactor * altitudeAlpha);
      ceilingMesh.visible = ceilingAlpha > 0.008;
      if (ceilingMesh.visible) {
        _floorColor.set(config.floorColor);
        setUniformVertexColor(
          ceilingBuild.geometry,
          ceilingBuild.vertexCount,
          _floorColor,
          ceilingAlpha,
        );
      }
    }
    if (ceilingOriginMesh) {
      const ceilingOriginAlpha =
        !editMode && config.reorientLookUpShowOrigin
          ? Math.min(1, config.floorOpacity * lookUpFactor * altitudeAlpha)
          : 0;
      ceilingOriginMesh.visible = ceilingOriginAlpha > 0.008;
      if (ceilingOriginMesh.visible) {
        _floorColor.set(config.floorColor);
        setUniformVertexColor(
          ceilingOriginBuild.geometry,
          ceilingOriginBuild.vertexCount,
          _floorColor,
          ceilingOriginAlpha,
        );
      }
    }
  });

  return (
    <group ref={rootGroupRef} userData={{ betterBoundaryVisual: true }}>
      <mesh
        ref={floorMeshRef}
        geometry={floorBuild.geometry}
        renderOrder={4}
        frustumCulled={false}
        {...({ pointerEvents: "none" } as Record<string, unknown>)}
      >
        <meshBasicMaterial
          color="#ffffff"
          vertexColors
          transparent
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>

      <mesh
        ref={wallMeshRef}
        geometry={wallBuild.geometry}
        renderOrder={5}
        frustumCulled={false}
        {...({ pointerEvents: "none" } as Record<string, unknown>)}
      >
        <meshBasicMaterial
          color="#ffffff"
          vertexColors
          transparent
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>

      <mesh
        ref={originMeshRef}
        geometry={originBuild.geometry}
        position={[originX, config.floorY + 0.008, originZ]}
        rotation={[0, originYawRad, 0]}
        scale={[config.originScale, 1, config.originScale]}
        visible={false}
        renderOrder={6}
        frustumCulled={false}
        {...({ pointerEvents: "none" } as Record<string, unknown>)}
      >
        <meshBasicMaterial
          color="#ffffff"
          vertexColors
          transparent
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>

      <mesh
        ref={ceilingMeshRef}
        geometry={ceilingBuild.geometry}
        renderOrder={4}
        frustumCulled={false}
        visible={false}
        {...({ pointerEvents: "none" } as Record<string, unknown>)}
      >
        <meshBasicMaterial
          color="#ffffff"
          vertexColors
          transparent
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>

      <mesh
        ref={ceilingOriginMeshRef}
        geometry={ceilingOriginBuild.geometry}
        position={[originX, config.reorientLookUpHeight - 0.008, originZ]}
        rotation={[0, originYawRad, 0]}
        scale={[config.originScale, 1, config.originScale]}
        visible={false}
        renderOrder={6}
        frustumCulled={false}
        {...({ pointerEvents: "none" } as Record<string, unknown>)}
      >
        <meshBasicMaterial
          color="#ffffff"
          vertexColors
          transparent
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>
    </group>
  );
}
