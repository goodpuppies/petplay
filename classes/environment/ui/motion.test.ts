import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { spring } from "math/time";
import {
  mixHexColor,
  type ScalarSpringEntry,
  SPRING_BOUNCY,
  SPRING_SMOOTH,
  SPRING_SNAPPY,
  SpringDriver,
} from "./motion.ts";

Deno.test("mixHexColor returns exact endpoints at t <= 0 and t >= 1", () => {
  assertEquals(mixHexColor("#26262b", "#ffaa00", 0), "#26262b");
  assertEquals(mixHexColor("#26262b", "#ffaa00", -0.5), "#26262b");
  assertEquals(mixHexColor("#26262b", "#ffaa00", 1), "#ffaa00");
  assertEquals(mixHexColor("#26262b", "#ffaa00", 2), "#ffaa00");
  assertEquals(mixHexColor("#26262b", "#26262b", 0.5), "#26262b");
});

Deno.test("mixHexColor blends in linear light (brighter midpoint than naive sRGB lerp)", () => {
  // Halfway between black (#000000) and white (#ffffff) in linear light is ~0.5 linear -> ~0.735 sRGB (~#bc).
  const mid = mixHexColor("#000000", "#ffffff", 0.5);
  assert(/^#[0-9a-f]{6}$/i.test(mid), `expected hex, got ${mid}`);
  const r = Number.parseInt(mid.slice(1, 3), 16);
  assert(r > 170 && r < 205, `expected linear midpoint ~188, got ${r} (${mid})`);
});

Deno.test("SpringDriver lazily registers on wake and unregisters once all springs settle", () => {
  let wakes = 0;
  let unsubs = 0;
  const driver = new SpringDriver(() => {
    wakes++;
    return () => {
      unsubs++;
    };
  });

  let latest = 0;
  const entry: ScalarSpringEntry = {
    state: spring.create(0),
    target: 1,
    config: SPRING_SMOOTH,
    onUpdate: (v) => {
      latest = v;
    },
  };

  assertEquals(driver.activeCount, 0);
  driver.activate(entry);
  assertEquals(wakes, 1);
  assertEquals(unsubs, 0);
  assertEquals(driver.activeCount, 1);

  // Step 2 seconds at 60 Hz — critically damped spring must settle cleanly without overshoot.
  let maxSeen = 0;
  for (let i = 0; i < 120; i++) {
    driver.step(1 / 60);
    if (latest > maxSeen) maxSeen = latest;
  }

  assertEquals(latest, 1);
  assert(maxSeen <= 1.0001, `critically damped spring overshot: ${maxSeen}`);
  assertEquals(driver.activeCount, 0);
  assertEquals(unsubs, 1);
});

Deno.test("SPRING_BOUNCY overshoots target before settling", () => {
  const driver = new SpringDriver();
  let latest = 0;
  let maxSeen = 0;
  const entry: ScalarSpringEntry = {
    state: spring.create(0),
    target: 1,
    config: SPRING_BOUNCY,
    onUpdate: (v) => {
      latest = v;
      if (v > maxSeen) maxSeen = v;
    },
  };

  driver.activate(entry);
  for (let i = 0; i < 180; i++) {
    driver.step(1 / 60);
  }

  assert(maxSeen > 1.02, `expected bouncy overshoot > 1.02, got ${maxSeen}`);
  assertAlmostEquals(latest, 1, 1e-4);
  assertEquals(driver.activeCount, 0);
});

Deno.test("SpringDriver clamps huge delta spikes so frame stalls do not explode", () => {
  const driver = new SpringDriver();
  let latest = 0;
  const entry: ScalarSpringEntry = {
    state: spring.create(0),
    target: 1,
    config: SPRING_SNAPPY,
    onUpdate: (v) => {
      latest = v;
    },
  };
  driver.activate(entry);
  driver.step(10); // 10-second stall
  assert(Number.isFinite(latest) && latest >= 0 && latest <= 1.2, `unexpected value ${latest}`);
});
