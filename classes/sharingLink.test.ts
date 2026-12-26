import { assertEquals } from "@std/assert";
import {
  claimSharingRestart,
  type SharingLink,
  type SharingLinkEvent,
  SharingLinkWatch,
} from "./sharingLink.ts";

function setup({ repairs, restarts }: { repairs: boolean; restarts: boolean }) {
  const expected: SharingLink = { manager: "instanceManager@1", source: "desktopSource@1" };
  const scene: SharingLink = { ...expected };
  const events: SharingLinkEvent[] = [];
  const watch = new SharingLinkWatch({
    actual: () => Promise.resolve({ ...scene }),
    expected: () => Promise.resolve(expected),
    repair: () => {
      if (repairs) Object.assign(scene, expected);
      return Promise.resolve();
    },
    restart: () => restarts,
    report: (event) => events.push(event),
  });
  return { scene, events, watch };
}

Deno.test("a scene that lost its manager gets it back, every time", async () => {
  const { scene, events, watch } = setup({ repairs: true, restarts: true });
  await watch.check();
  assertEquals(events, []);
  for (let i = 0; i < 2; i++) {
    scene.manager = null;
    await watch.check();
    await watch.check();
  }
  assertEquals(events, ["reconnected", "reconnected"]);
  assertEquals(scene.manager, "instanceManager@1");
});

Deno.test("a link lost again right after it was restored restarts PetPlay", async () => {
  const { scene, events, watch } = setup({ repairs: true, restarts: true });
  scene.source = null;
  await watch.check();
  scene.source = null;
  await watch.check();
  await watch.check();
  assertEquals(events, ["reconnected", "restarting"]);
});

Deno.test("a link that cannot be restored is reported once when a restart is not possible", async () => {
  const { scene, events, watch } = setup({ repairs: false, restarts: false });
  scene.manager = null;
  for (let i = 0; i < 3; i++) await watch.check();
  assertEquals(events, ["broken"]);
});

Deno.test("a test's own manager is left alone", async () => {
  const { scene, events, watch } = setup({ repairs: true, restarts: true });
  scene.manager = "instanceManager@fake";
  await watch.check();
  assertEquals([scene.manager, events.length], ["instanceManager@fake", 0]);
});

Deno.test("PetPlay restarts for this once, not again in the run after", () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-sharing-link-" });
  try {
    const now = Date.now();
    assertEquals(claimSharingRestart(dir, now), true);
    assertEquals(claimSharingRestart(dir, now + 60_000), false);
    assertEquals(claimSharingRestart(dir, now + 13 * 60 * 60_000), true);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
