/**
 * CPU & GC microbenchmarks for PetPlay's per-frame JS hot paths.
 *
 * Run with:
 *   deno task bench --no-save
 *   deno task bench --baseline --name initial
 *   deno task bench inspect --object-layouts
 */
import { bench, group } from "@pmndrs/labs";
import * as THREE from "three";
import { spring } from "math/time";
import {
  mixHexColor,
  type ScalarSpringEntry,
  SPRING_BOUNCY,
  SPRING_SNAPPY,
  SpringDriver,
} from "../classes/environment/ui/motion.ts";
import {
  angleBetweenDeg,
  nextAutoHidden,
  stepAutoHideFade,
} from "../classes/environment/displayInstance/autoHide.ts";
import {
  applyLaserGrabSmoothing,
  CarrySmoother,
} from "../classes/environment/grabSmoothing.ts";
import {
  commitNodeTransform,
  createInitialSpatialGraph,
  getSpatialNodeWorldMatrix,
  spawnHingedDisplay,
} from "../classes/environment/spatialGraph.ts";

group("motion @ui @hotpath", () => {
  bench("SpringDriver.step (12 active springs)", function* () {
    const driver = new SpringDriver();
    const entries: ScalarSpringEntry[] = [];
    for (let i = 0; i < 12; i++) {
      let sink = 0;
      const entry: ScalarSpringEntry = {
        state: spring.create(0),
        target: 1,
        config: i % 2 === 0 ? SPRING_SNAPPY : SPRING_BOUNCY,
        onUpdate: (v) => {
          sink = v;
        },
      };
      entries.push(entry);
      driver.activate(entry);
    }
    let toggle = 1;
    yield () => {
      if (driver.activeCount === 0) {
        toggle = toggle === 1 ? 0 : 1;
        for (const e of entries) {
          e.target = toggle;
          driver.activate(e);
        }
      }
      driver.step(1 / 90);
    };
  });

  bench("mixHexColor (cached endpoints)", function* () {
    mixHexColor("#26262b", "#ffaa00", 0.5);
    let t = 0.01;
    yield () => {
      t += 0.03;
      if (t >= 0.99) t = 0.01;
      return mixHexColor("#26262b", "#ffaa00", t);
    };
  });
});

group("grab-and-carry @vr @hotpath", () => {
  bench("CarrySmoother.step (120 Hz vsync)", function* () {
    const smoother = new CarrySmoother();
    const mat = new THREE.Matrix4().makeTranslation(0.2, 1.4, -1.2);
    const pos = new THREE.Vector3(0.2, 1.4, -1.2);
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3(1, 1, 1);
    let now = 1000;
    smoother.step(mat.elements, 0.3, now);
    yield () => {
      now += 8.333;
      pos.x = 0.2 + 0.1 * Math.sin(now * 0.002);
      mat.compose(pos, quat, scale);
      return smoother.step(mat.elements, 0.3, now);
    };
  });

  bench("applyLaserGrabSmoothing (pos+quat+scale)", function* () {
    const obj = new THREE.Object3D();
    const prevPos = new THREE.Vector3(0, 1.4, -1.2);
    const prevQuat = new THREE.Quaternion();
    const prevScale = new THREE.Vector3(1, 1, 1);
    const axis = new THREE.Vector3(0, 1, 0);
    let step = 0;
    yield () => {
      step++;
      obj.position.set(0.05 * Math.sin(step * 0.05), 1.4, -1.2);
      obj.quaternion.setFromAxisAngle(axis, 0.1 * Math.sin(step * 0.03));
      obj.scale.setScalar(1 + 0.05 * Math.sin(step * 0.04));
      applyLaserGrabSmoothing(obj, prevPos, prevQuat, 0.3, 1 / 90, prevScale);
      prevPos.copy(obj.position);
      prevQuat.copy(obj.quaternion);
      prevScale.copy(obj.scale);
    };
  });

  bench("spring.damp (120 Hz widthMeters + 1-hand resize)", function* () {
    const widthSpring = spring.create(1.0);
    let t = 0;
    yield () => {
      t += 1 / 120;
      const targetW = 1.0 + 0.35 * Math.sin(t * 2.5);
      spring.damp(widthSpring, targetW, 0.022, 1 / 120);
      return widthSpring.value;
    };
  });
});

group("spatialGraph @hierarchy @hotpath", () => {
  bench("getSpatialNodeWorldMatrix (3 displays + keyboard)", function* () {
    let g = createInitialSpatialGraph();
    const rootId = Object.keys(g.nodes).find((id) => g.nodes[id].kind === "display")!;
    g = spawnHingedDisplay(g, rootId, "right");
    g = spawnHingedDisplay(g, rootId, "left");
    const ids = Object.keys(g.nodes);
    yield () => {
      let acc = 0;
      for (let i = 0; i < ids.length; i++) {
        const m = getSpatialNodeWorldMatrix(g, ids[i]);
        if (m) acc += m.elements[12];
      }
      return acc;
    };
  });

  bench("commitNodeTransform (clone + normalize 4-node graph)", function* () {
    let g = createInitialSpatialGraph();
    const rootId = Object.keys(g.nodes).find((id) => g.nodes[id].kind === "display")!;
    g = spawnHingedDisplay(g, rootId, "right");
    g = spawnHingedDisplay(g, rootId, "left");
    let x = 0;
    yield () => {
      x += 0.001;
      g = commitNodeTransform(g, rootId, {
        position: [x, 1.4, -1.2],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      });
      return g;
    };
  });
});

group("autoHide @display @hotpath", () => {
  bench("angleBetweenDeg + nextAutoHidden + stepAutoHideFade (6 displays)", function* () {
    const head = { x: 0, y: 0, z: -1 };
    const normals = [
      { x: 0, y: 0, z: -1 },
      { x: 0.4, y: 0.1, z: -0.91 },
      { x: -0.5, y: 0.2, z: -0.84 },
      { x: 0.85, y: 0, z: -0.52 },
      { x: -0.9, y: 0.1, z: -0.42 },
      { x: 0.1, y: -0.6, z: -0.79 },
    ];
    const hidden = [false, false, false, true, true, false];
    const factors = [1, 1, 1, 0, 0, 0.5];
    yield () => {
      let acc = 0;
      for (let i = 0; i < normals.length; i++) {
        const deg = angleBetweenDeg(head, normals[i]);
        const h = nextAutoHidden(hidden[i], deg);
        hidden[i] = h;
        factors[i] = stepAutoHideFade(factors[i], h, 1 / 90);
        acc += factors[i];
      }
      return acc;
    };
  });
});
