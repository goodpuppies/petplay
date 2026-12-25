import { gameWindow, shrinkFrame, type WindowInfo } from "./watchWindow.ts";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const win = (id: string, pid: number, width: number, height: number, minimized = false) =>
  ({ id, pid, width, height, minimized, title: "", app: "", x: 0, y: 0, active: false }) as WindowInfo;

Deno.test("the game's window is its largest shown one", () => {
  const windows = [
    win("other", 1, 4000, 4000),
    win("small", 2, 200, 100),
    win("game", 2, 1920, 1080),
    win("minimised", 2, 3000, 2000, true),
  ];
  assert(gameWindow(windows, 2)?.id === "game", "largest shown");
  assert(gameWindow(windows, 3) === null, "none");
});

Deno.test("shrinking keeps the shape, the channels and the average", () => {
  // Left half blue 200, right half red 100.
  const width = 192, height = 108;
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    pixels.set(i % width < width / 2 ? [200, 0, 0, 255] : [0, 0, 100, 255], i * 4);
  }
  const small = shrinkFrame({ pixels, width, height }, 48);
  assert(small.width === 48 && small.height === 27, `${small.width}x${small.height}`);
  assert(small.pixels.length === 48 * 27 * 4, "size");
  assert([...small.pixels.slice(0, 4)].join() === "200,0,0,255", "left");
  assert([...small.pixels.slice(-4)].join() === "0,0,100,255", "right");
  const one = shrinkFrame({ pixels, width, height }, 1);
  assert([...one.pixels.slice(0, 3)].join() === "100,0,50", `average ${one.pixels}`);
});

Deno.test("a frame already small enough is copied, not enlarged", () => {
  const pixels = Uint8Array.from({ length: 24 }, (_, i) => i);
  const same = shrinkFrame({ pixels, width: 3, height: 2 }, 48);
  assert(same.width === 3 && same.height === 2 && same.pixels !== pixels, "copy");
  assert(same.pixels.join() === pixels.join(), "same pixels");
});
