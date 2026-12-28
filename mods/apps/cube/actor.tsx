/**
 * The example of `docs/development/scene-actors.md`: a cube that everyone you share it with sees in
 * the same place and the same colour, and can pick up, resize and press. Copy the folder to start an
 * app of your own. `deno task actor serve mods/apps/cube`
 *
 * `runObjectActor` does the sharing, hot reload and grabbing; `docs/development/shared-apps.md` shows
 * what it does, step by step.
 */
import { runObjectActor } from "@petplay/classes/sceneActors/objectActor.tsx";
import { pressable } from "@petplay/classes/sceneActors/pressable.ts";
import { sharedState } from "@petplay/classes/sceneActors/sharedState.ts";

const SIZE = [0.2, 0.2, 0.2] as const;
/** Each colour, and the one after it. */
const NEXT = { hotpink: "gold", gold: "deepskyblue", deepskyblue: "hotpink" } as const;
type Color = keyof typeof NEXT;

const shared = sharedState({ color: "hotpink" as Color });

function Cube() {
  const { color } = shared.use();
  return (
    <mesh {...pressable(() => shared.set({ color: NEXT[color] }))}>
      <boxGeometry args={[...SIZE]} />
      <meshStandardMaterial color={color} />
    </mesh>
  );
}

runObjectActor({ name: "cube", size: SIZE, View: Cube, shared });
