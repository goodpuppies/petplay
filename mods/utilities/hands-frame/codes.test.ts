import { assert, assertEquals } from "@std/assert";
import { findCodes, linkLabel, webLink } from "./codes.ts";

// From `qrencode`: a row of modules per word, in hexadecimal.
const LINK = "1fcc337f 10470141 175b555d 1752185d 1750e35d 1052f441 1fd5557f 0016a400 17cd697c 0d153f71 07dc01b0 198857aa 1f711a0c 08bae6f1 04cdf57c 129aa192 05776a0c 1c853bf5 14480514 158a5302 12e50ff7 001ce91f 1fc0fb5c 105aa311 175479f5 175e8bac 175ab4fe 104ff57a 1fd3def4";
const NOTE = "1fcb97f 1043f41 175835d 1759f5d 175355d 105f641 1fd557f 001d200 17c3c7c 02131a0 0aed6ff 140c683 0956efc 1b3d42c 1164ab3 130908a 127d9ff 001451b 1fcb95b 1056310 17523f7 1759afb 1754ca9 1049b61 1fdd40f";

type Paint = { code: string; x: number; y: number; module: number; turn?: number; far?: number };

/** A picture with codes on white cards, turned by `turn` and with `far` as perspective. */
function picture(width: number, height: number, paints: Paint[]): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < pixels.length; i++) pixels[i] = i % 4 === 3 ? 255 : 40 + (i * 7919 >> 5) % 60;
  for (const { code, x, y, module, turn = 0, far = 0 } of paints) {
    const rows = code.split(" ");
    const size = rows.length;
    const dark = rows.map((row) => BigInt(`0x${row}`));
    const reach = Math.ceil(module * size);
    for (let py = -reach; py < reach; py++) {
      for (let px = -reach; px < reach; px++) {
        const u = px * Math.cos(turn) + py * Math.sin(turn), v = py * Math.cos(turn) - px * Math.sin(turn);
        const depth = 1 - far * u / reach;
        const column = Math.floor(u / depth / module + size / 2), row = Math.floor(v / depth / module + size / 2);
        if (column < -4 || row < -4 || column >= size + 4 || row >= size + 4) continue;
        const inside = column >= 0 && row >= 0 && column < size && row < size;
        const black = inside && (dark[row]! >> BigInt(size - 1 - column) & 1n) === 1n;
        pixels.fill(black ? 20 : 235, ((y + py) * width + x + px) * 4, ((y + py) * width + x + px) * 4 + 3);
      }
    }
  }
  return pixels;
}

Deno.test("a code seen at an angle is read, and its link can be opened", async () => {
  const seen = picture(1600, 1000, [{ code: LINK, x: 700, y: 500, module: 9, turn: 0.35, far: 0.2 }]);
  const link = "https://example.com/petplay?x=1";
  assertEquals(await findCodes(seen, 1600, 1000), [{ text: link, link }]);
});

Deno.test("two codes in one large picture, one of them small", async () => {
  const seen = picture(2800, 1700, [
    { code: LINK, x: 600, y: 800, module: 14 },
    { code: NOTE, x: 2100, y: 900, module: 5 },
  ]);
  const start = performance.now();
  const codes = await findCodes(seen, 2800, 1700);
  console.log(`${Math.round(performance.now() - start)} ms`);
  assertEquals(codes.map((code) => code.link !== null).sort(), [false, true]);
  assert(codes.some((code) => code.text === "Wifi password: hunter2"));
});

Deno.test("a picture without codes has none", async () => {
  assertEquals(await findCodes(picture(1600, 900, []), 1600, 900), []);
});

Deno.test("only web links open, and they show the site they really lead to", () => {
  for (const text of ["file:///etc/passwd", "steam://run/1", "javascript:alert(1)", "hello", ""]) {
    assertEquals(webLink(text), null);
  }
  assertEquals(linkLabel(webLink("https://vrchat.com@evil.example/x")!), "evil.example/x");
  assert(linkLabel(webLink("https://vrchаt.com/")!).startsWith("xn--"));
});
