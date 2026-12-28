/** A screen with nothing real on it, to grab and share in films: an app like `mods/apps/cube`. */
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { Text } from "@petplay/classes/environment/ui/text.tsx";
import { runObjectActor } from "@petplay/classes/sceneActors/objectActor.tsx";

export const SIZE = [0.88, 0.52, 0.03] as const;
const PIXEL = 0.001;
const BARS = ["#ff8fc7", "#ffd24a", "#7fe3b0", "#6fc8ff", "#b69cff"];

function Window({ width, height, color, title, lines }: {
  width: number;
  height: number;
  color: string;
  title: string;
  lines: readonly number[];
}) {
  return (
    <Container
      width={width}
      height={height}
      flexDirection="column"
      gap={14}
      padding={20}
      borderRadius={18}
      backgroundColor="#2b2546"
    >
      <Container alignItems="center" gap={10}>
        <Container width={16} height={16} borderRadius={8} backgroundColor={color} />
        <Text fontSize={22} color="#f1ecff">{title}</Text>
      </Container>
      {lines.map((share, index) => (
        <Container
          key={index}
          width={(width - 40) * share}
          height={12}
          borderRadius={6}
          backgroundColor={index === 0 ? color : "#4d4570"}
        />
      ))}
    </Container>
  );
}

function Screen() {
  return (
    <>
      <mesh>
        <boxGeometry args={[SIZE[0], SIZE[1], 0.022]} />
        <meshStandardMaterial color="#17151d" roughness={0.7} />
      </mesh>
      <group position={[0, 0, 0.0125]}>
        <Container
          pixelSize={PIXEL}
          width={SIZE[0] / PIXEL - 24}
          height={SIZE[1] / PIXEL - 24}
          borderRadius={14}
          backgroundColor="#6d5bb0"
          flexDirection="column"
          justifyContent="space-between"
          padding={28}
        >
          <Container gap={24}>
            <Window
              width={470}
              height={300}
              color="#ff8fc7"
              title="Movie night"
              lines={[0.9, 0.75, 0.82, 0.4, 0.66]}
            />
            <Window width={306} height={220} color="#6fc8ff" title="Notes" lines={[0.7, 0.9, 0.5]} />
          </Container>
          <Container gap={12} justifyContent="center">
            {BARS.map((color) => (
              <Container
                key={color}
                width={52}
                height={52}
                borderRadius={14}
                backgroundColor={color}
              />
            ))}
          </Container>
        </Container>
      </group>
    </>
  );
}

runObjectActor({ name: "dummy-screen", size: SIZE, View: Screen });
