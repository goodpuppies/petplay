/**
 * The example of `docs/development/scene-actors.md`: a cube that everyone you share it with sees in
 * the same place, and can pick up and resize. Copy the folder to start an app of your own.
 * `deno task actor serve mods/apps/cube`
 *
 * `runObjectActor` does the sharing, hot reload and grabbing; `docs/development/shared-apps.md` shows
 * what it does, step by step.
 */
import { runObjectActor } from "@petplay/classes/sceneActors/objectActor.tsx";

const SIZE = [0.2, 0.2, 0.2] as const;

function Cube() {
  return (
    <mesh>
      <boxGeometry args={[...SIZE]} />
      <meshStandardMaterial color="hotpink" />
    </mesh>
  );
}

runObjectActor({ name: "cube", size: SIZE, View: Cube });
