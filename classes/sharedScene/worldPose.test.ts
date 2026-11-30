import { assertAlmostEquals } from "@std/assert";
import { Group, Matrix4, Quaternion, Vector3 } from "three/webgpu";
import { poseMatrix, presentWorldPose, readWorldPose } from "./worldPose.ts";
Deno.test("shared poses survive different participant origins, scale, parent transforms and recenter", () => {
  const sourceParent = new Group(), source = new Group();
  sourceParent.position.set(3, 1, -2);
  sourceParent.rotation.y = 0.4;
  sourceParent.add(source);
  source.position.set(1, 2, -3);
  source.rotation.set(0.2, 0.6, -0.1);
  source.scale.setScalar(1.3);
  const originA = new Matrix4().compose(
    new Vector3(10, -2, 5),
    new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.8),
    new Vector3(0.5, 0.5, 0.5),
  );
  const accepted = readWorldPose(source, originA);
  const remoteParent = new Group(), remote = new Group();
  remoteParent.position.set(-2, 4, 6);
  remoteParent.rotation.y = -1;
  remoteParent.add(remote);
  for (const translation of [new Vector3(-4, 2, 8), new Vector3(20, 1, -15)]) {
    const originB = new Matrix4().compose(
      translation,
      new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -1.3),
      new Vector3(2, 2, 2),
    );
    presentWorldPose(remote, accepted, originB);
    const roundtrip = poseMatrix(readWorldPose(remote, originB));
    poseMatrix(accepted).elements.forEach((v, i) =>
      assertAlmostEquals(roundtrip.elements[i], v, 1e-9)
    );
  }
});
