/**
 * A plush you can pick up, and that everyone you share it with sees in the same place.
 * `deno task actor run actors/fumo --share`
 *
 * The model is "Deepseek Fumo" by xunbile, CC-BY-4.0 (`LICENSE.txt`), with its textures baked into
 * vertex colours, 36 cm tall.
 */
import { inflateSync } from "node:zlib";
import * as THREE from "three";
import { runObjectActor } from "@petplay/classes/sceneActors/objectActor.tsx";

/** Deflated: vertex and index counts (u32), positions, normals (f32×3), colours (u8×3), indices. */
function readModel(): THREE.BufferGeometry {
  const raw = inflateSync(Deno.readFileSync(new URL("./fumo.bin", import.meta.url)));
  const data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  const [vertices, indices] = new Uint32Array(data, 0, 2);
  let at = 8;
  const take = (bytes: number) => data.slice(at, at += bytes);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(take(vertices! * 12)), 3),
  );
  geometry.setAttribute(
    "normal",
    new THREE.BufferAttribute(new Float32Array(take(vertices! * 12)), 3),
  );
  geometry.setAttribute(
    "color",
    new THREE.BufferAttribute(new Uint8Array(take(vertices! * 3)), 3, true),
  );
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(take(indices! * 4)), 1));
  geometry.center();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

const model = readModel();
const size = model.boundingBox!.getSize(new THREE.Vector3());

function Fumo() {
  return (
    <mesh geometry={model}>
      <meshStandardMaterial vertexColors roughness={0.85} metalness={0} side={THREE.DoubleSide} />
    </mesh>
  );
}

runObjectActor({ name: "fumo", size: [size.x, size.y, size.z], View: Fumo });
