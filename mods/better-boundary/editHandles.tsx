import React, { useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import { computeBoundaryFrameTransform } from "./boundaryMesh.tsx";
import { clamp } from "./geometry.ts";
import type { Point2D } from "./types.ts";

const HANDLE_HEIGHT = 0.92;
const MIDPOINT_HEIGHT = 0.68;
const MAX_COORD = 8.0;

const _plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _hit = new THREE.Vector3();
const _localRay = new THREE.Ray();
const _localPoint = new THREE.Vector3();
const _savedToPetplayMat = new THREE.Matrix4();
const _petplayToSavedMat = new THREE.Matrix4();

type PointerEventLike = {
  pointerId?: number;
  point?: THREE.Vector3;
  ray?: THREE.Ray;
  target?: {
    setPointerCapture?: (id: number) => void;
    releasePointerCapture?: (id: number) => void;
  };
  stopPropagation?: () => void;
};

function intersectHorizontalPlane(
  e: PointerEventLike,
  planeY: number,
  worldToLocal: THREE.Matrix4,
): { x: number; z: number } | null {
  if (e.ray) {
    _localRay.copy(e.ray).applyMatrix4(worldToLocal);
    _plane.constant = -planeY;
    if (_localRay.intersectPlane(_plane, _hit)) {
      return {
        x: clamp(_hit.x, -MAX_COORD, MAX_COORD),
        z: clamp(_hit.z, -MAX_COORD, MAX_COORD),
      };
    }
  }
  if (e.point) {
    _localPoint.copy(e.point).applyMatrix4(worldToLocal);
    return {
      x: clamp(_localPoint.x, -MAX_COORD, MAX_COORD),
      z: clamp(_localPoint.z, -MAX_COORD, MAX_COORD),
    };
  }
  return null;
}

function CornerHandle({
  index,
  point,
  floorY,
  selected,
  onSelect,
  onMove,
  onCommit,
}: {
  index: number;
  point: Point2D;
  floorY: number;
  selected: boolean;
  onSelect: (index: number) => void;
  onMove: (index: number, x: number, z: number) => void;
  onCommit: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const activePointerId = useRef<number | null>(null);
  const planeY = floorY + HANDLE_HEIGHT;

  const orbColor = dragging
    ? "#ffffff"
    : selected
    ? "#ffd166"
    : hovered
    ? "#7cf2ff"
    : "#38e8ff";

  return (
    <group position={[point.x, floorY, point.z]}>
      {/* Vertical guide post from floor to waist height */}
      <mesh
        position={[0, HANDLE_HEIGHT * 0.5, 0]}
        renderOrder={10}
        {...({ pointerEvents: "none" } as Record<string, unknown>)}
      >
        <cylinderGeometry args={[0.009, 0.009, HANDLE_HEIGHT, 10]} />
        <meshBasicMaterial
          color={orbColor}
          transparent
          opacity={dragging ? 0.95 : 0.72}
          depthWrite={false}
        />
      </mesh>

      {/* Floor target ring */}
      <mesh
        position={[0, 0.008, 0]}
        rotation={[-Math.PI / 2, 0, 0]}
        renderOrder={10}
        {...({ pointerEvents: "none" } as Record<string, unknown>)}
      >
        <ringGeometry args={[0.05, 0.08, 20]} />
        <meshBasicMaterial
          color={orbColor}
          transparent
          opacity={0.85}
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>

      {/* Interactive draggable orb */}
      <mesh
        position={[0, HANDLE_HEIGHT, 0]}
        renderOrder={12}
        scale={dragging ? 1.25 : hovered ? 1.12 : 1.0}
        onPointerOver={(e) => {
          (e as unknown as PointerEventLike).stopPropagation?.();
          setHovered(true);
        }}
        onPointerOut={() => setHovered(false)}
        onPointerDown={(e) => {
          const ev = e as unknown as PointerEventLike;
          ev.stopPropagation?.();
          onSelect(index);
          setDragging(true);
          if (ev.pointerId != null) {
            activePointerId.current = ev.pointerId;
            ev.target?.setPointerCapture?.(ev.pointerId);
          }
        }}
        onPointerMove={(e) => {
          if (!dragging) return;
          const ev = e as unknown as PointerEventLike;
          if (activePointerId.current != null && ev.pointerId !== activePointerId.current) return;
          ev.stopPropagation?.();
          const hit = intersectHorizontalPlane(ev, planeY, _petplayToSavedMat);
          if (hit) onMove(index, hit.x, hit.z);
        }}
        onPointerUp={(e) => {
          if (!dragging) return;
          const ev = e as unknown as PointerEventLike;
          ev.stopPropagation?.();
          if (activePointerId.current != null) {
            ev.target?.releasePointerCapture?.(activePointerId.current);
          }
          activePointerId.current = null;
          setDragging(false);
          onCommit();
        }}
      >
        <sphereGeometry args={[0.068, 16, 16]} />
        <meshBasicMaterial color={orbColor} transparent opacity={0.95} />
      </mesh>
    </group>
  );
}

function MidpointAddHandle({
  edgeIndex,
  a,
  b,
  floorY,
  onInsert,
}: {
  edgeIndex: number;
  a: Point2D;
  b: Point2D;
  floorY: number;
  onInsert: (afterIndex: number, x: number, z: number) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const mx = (a.x + b.x) * 0.5;
  const mz = (a.z + b.z) * 0.5;

  return (
    <group position={[mx, floorY, mz]}>
      <mesh
        position={[0, MIDPOINT_HEIGHT * 0.5, 0]}
        renderOrder={9}
        {...({ pointerEvents: "none" } as Record<string, unknown>)}
      >
        <cylinderGeometry args={[0.005, 0.005, MIDPOINT_HEIGHT, 8]} />
        <meshBasicMaterial
          color="#42f5a7"
          transparent
          opacity={hovered ? 0.85 : 0.4}
          depthWrite={false}
        />
      </mesh>
      <mesh
        position={[0, MIDPOINT_HEIGHT, 0]}
        renderOrder={11}
        scale={hovered ? 1.25 : 1.0}
        onPointerOver={(e) => {
          (e as unknown as PointerEventLike).stopPropagation?.();
          setHovered(true);
        }}
        onPointerOut={() => setHovered(false)}
        onClick={(e) => {
          (e as unknown as PointerEventLike).stopPropagation?.();
          onInsert(edgeIndex, mx, mz);
        }}
      >
        <octahedronGeometry args={[0.044, 0]} />
        <meshBasicMaterial
          color={hovered ? "#a4ffd4" : "#42f5a7"}
          transparent
          opacity={0.9}
        />
      </mesh>
    </group>
  );
}

export function EditHandles({
  points,
  anchorToRaw,
  floorY,
  selectedIndex,
  onSelect,
  onMoveCorner,
  onInsertCorner,
  onCommit,
}: {
  points: readonly Point2D[];
  anchorToRaw: readonly number[] | null;
  floorY: number;
  selectedIndex: number | null;
  onSelect: (index: number) => void;
  onMoveCorner: (index: number, x: number, z: number) => void;
  onInsertCorner: (afterIndex: number, x: number, z: number) => void;
  onCommit: () => void;
}) {
  const rootRef = useRef<THREE.Group>(null);

  useFrame(() => {
    computeBoundaryFrameTransform(anchorToRaw, _savedToPetplayMat, _petplayToSavedMat);
    if (rootRef.current) {
      rootRef.current.matrixAutoUpdate = false;
      rootRef.current.matrix.copy(_savedToPetplayMat);
      rootRef.current.matrixWorldNeedsUpdate = true;
    }
  });

  return (
    <group
      ref={rootRef}
      userData={{ betterBoundaryEditHandles: true, blockGameInput: true }}
      {...({ pointerEventsOrder: 24 } as Record<string, unknown>)}
    >
      {points.map((pt, i) => (
        <CornerHandle
          key={`corner-${i}`}
          index={i}
          point={pt}
          floorY={floorY}
          selected={selectedIndex === i}
          onSelect={onSelect}
          onMove={onMoveCorner}
          onCommit={onCommit}
        />
      ))}

      {points.map((a, i) => {
        const b = points[(i + 1) % points.length]!;
        if (Math.hypot(b.x - a.x, b.z - a.z) < 0.25) return null;
        return (
          <MidpointAddHandle
            key={`mid-${i}`}
            edgeIndex={i}
            a={a}
            b={b}
            floorY={floorY}
            onInsert={onInsertCorner}
          />
        );
      })}
    </group>
  );
}
