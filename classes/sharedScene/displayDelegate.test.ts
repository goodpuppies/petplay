import { assert, assertEquals, assertRejects } from "@std/assert";
import { type ActorId, PostalService } from "../../submodules/stageforge/mod.ts";
import type { DisplayPose, DisplaySnapshot, GrabResult } from "./displayDelegate.ts";

type View = { accepted: DisplaySnapshot; presented: DisplayPose };
const pose = (x: number): DisplayPose => ({
  position: [x, 1, 0],
  orientation: [0, 0, 0, 1],
  scale: [1, 1, 1],
});

async function fixture(remote = true, grabLeaseMs?: number) {
  const postal = new PostalService();
  PostalService.performanceLoggingActive = false;
  const hosts: ActorId[] = [];
  const host = async () => {
    const id = await postal.add("../../tests/display-delegate/host.ts", import.meta.url);
    hosts.push(id);
    return id;
  };
  const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
    postal.PostMessage({ target, type, payload }, true) as Promise<T>;
  const owner = await host();
  const ownerId = await call<ActorId>(owner, "OWN", { remote, grabLeaseMs });
  const b = await host();
  const bId = await call<ActorId>(b, "CONNECT", ownerId);
  const c = await host();
  const cId = await call<ActorId>(c, "CONNECT", ownerId);
  const wait = async (target: ActorId, matches: (value: View) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const value = await call<View>(target, "GET");
      if (matches(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Display state did not converge");
  };
  const inject = (sender: ActorId, type: string, payload: unknown) =>
    postal.OnMessage({ address: { fm: sender, to: ownerId }, type, payload });
  const close = async () => {
    for (const id of hosts.reverse()) await postal.shutdown(id, { bestEffort: true });
  };
  return { postal, call, owner, ownerId, b, bId, c, cId, wait, inject, close };
}

Deno.test("display delegates arbitrate concurrent grabs and release immediately", async () => {
  const f = await fixture();
  try {
    const [b, c] = await Promise.all([
      f.call<GrabResult>(f.b, "BEGIN"),
      f.call<GrabResult>(f.c, "BEGIN"),
    ]);
    assert(b.ok !== c.ok);
    const winner = b.ok ? f.b : f.c;
    const loser = b.ok ? f.c : f.b;
    const winnerId = b.ok ? f.bId : f.cId;
    const denial = b.ok ? c : b;
    assert(!denial.ok && denial.reason === "locked");
    assertEquals(denial.holder, winnerId);
    const moved = await f.call<View & { moved: DisplayPose; immediate: boolean }>(
      winner,
      "MOVE_RELEASE",
      pose(3),
    );
    assert(moved.immediate);
    assertEquals(moved.presented, pose(3));
    assertEquals(moved.moved, pose(3));
    assertEquals(moved.accepted.pose, pose(0));
    await f.wait(
      loser,
      (value) => value.accepted.pose.position[0] === 3 && value.accepted.grab === null,
    );
    const next = await f.call<GrabResult>(loser, "BEGIN");
    assert(next.ok);
    const previous = b.ok ? b : c;
    assert(previous.ok);
    // Delayed updates and release from a previous grab cannot affect a later grab.
    await f.inject(winnerId, "UPDATE_GRAB", {
      token: previous.token,
      sequence: 999,
      pose: pose(99),
    });
    await f.inject(winnerId, "END_GRAB", { token: previous.token, sequence: 1000, pose: pose(99) });
    const current = (await f.call<View>(f.owner, "GET")).accepted;
    assertEquals(current.pose, pose(3));
    assertEquals(current.grab?.token, next.token);
  } finally {
    await f.close();
  }
});

Deno.test("display owner rejects out-of-order, invalid and foreign updates", async () => {
  const f = await fixture();
  try {
    const grab = await f.call<GrabResult>(f.b, "BEGIN");
    assert(grab.ok);
    await f.inject(f.bId, "UPDATE_GRAB", { token: grab.token, sequence: 10, pose: pose(10) });
    await f.inject(f.bId, "UPDATE_GRAB", { token: grab.token, sequence: 9, pose: pose(9) });
    await f.inject(f.cId, "END_GRAB", { token: grab.token, sequence: 11, pose: pose(11) });
    await f.inject(f.bId, "UPDATE_GRAB", {
      token: grab.token,
      sequence: 12,
      pose: { ...pose(12), scale: [-1, 1, 1] },
    });
    const current = await f.wait(f.owner, (value) => value.accepted.pose.position[0] === 10);
    assertEquals(current.accepted.grab?.holder, f.bId);
    assertEquals(current.accepted.pose, pose(10));
  } finally {
    await f.close();
  }
});

Deno.test("display replicas release grabs on graceful host shutdown; owner shutdown closes replicas", async () => {
  const f = await fixture();
  try {
    assert((await f.call<GrabResult>(f.b, "CANCEL_BEGIN")).ok === false);
    await f.wait(f.owner, (value) => value.accepted.grab === null);
    assertEquals(await f.call(f.b, "CANCEL_AFTER_GRANT"), { ok: false, reason: "cancelled" });
    await f.wait(f.owner, (value) => value.accepted.grab === null);
    assert((await f.call<GrabResult>(f.b, "BEGIN")).ok);
    await f.postal.shutdown(f.b);
    await f.wait(f.c, (value) => value.accepted.grab === null);
    assert((await f.call<GrabResult>(f.c, "BEGIN")).ok);
    await f.call(f.owner, "DISPOSE");
    // CLOSED is sent before owner disposal; flush the remaining actor messages.
    await f.call(f.c, "GET");
    await assertRejects(() => f.call(f.c, "BEGIN"), Error, "disconnected");
  } finally {
    await f.close();
  }
});

Deno.test("display replicas are view-only by default while the owner uses the same grab API", async () => {
  const f = await fixture(false);
  try {
    assertEquals(await f.call(f.b, "BEGIN"), { ok: false, reason: "forbidden" });
    assert((await f.call<GrabResult>(f.owner, "BEGIN")).ok);
    await f.call(f.owner, "MOVE_RELEASE", pose(5));
    await f.wait(
      f.b,
      (value) => value.accepted.grab === null && value.accepted.pose.position[0] === 5,
    );
  } finally {
    await f.close();
  }
});

Deno.test("display wrapper blocks denied movement and releases without waiting", async () => {
  const f = await fixture();
  try {
    assert((await f.call<GrabResult>(f.b, "WRAPPER_BEGIN")).ok);
    const denied = await f.call<GrabResult>(f.c, "WRAPPER_BEGIN");
    assert(!denied.ok && denied.reason === "locked");
    const state = await f.call<{ interaction: { phase: string; holder: ActorId } }>(
      f.c,
      "WRAPPER_STATE",
    );
    assertEquals(state.interaction.phase, "locked");
    assertEquals(state.interaction.holder, f.bId);
    assertEquals(await f.call(f.c, "WRAPPER_UPDATE", pose(99)), pose(0));
    assertEquals(await f.call(f.b, "WRAPPER_UPDATE", pose(2)), pose(2));
    assertEquals((await f.call<{ phase: string }>(f.b, "WRAPPER_END", pose(3))).phase, "idle");
    await f.wait(
      f.c,
      (value) => value.accepted.pose.position[0] === 3 && value.accepted.grab === null,
    );
    assert((await f.call<GrabResult>(f.c, "WRAPPER_BEGIN")).ok);
  } finally {
    await f.close();
  }
});

Deno.test("the owner releases a grab whose holder went silent past the lease", async () => {
  const f = await fixture(true, 300);
  try {
    // c's host actor takes the grab directly and never renews it: a crashed peer.
    const silent = await f.call<{ result: GrabResult }>(f.c, "SILENT_GRAB", f.ownerId);
    assert(silent.result.ok);
    const denied = await f.call<GrabResult>(f.b, "BEGIN");
    assert(!denied.ok && denied.reason === "locked");
    await f.wait(f.b, (value) => value.accepted.grab === null);
    const granted = await f.call<GrabResult>(f.b, "BEGIN");
    assert(granted.ok);
  } finally {
    await f.close();
  }
});

Deno.test("a holder that holds still keeps its grab past the lease", async () => {
  const f = await fixture(true, 1000);
  try {
    const held = await f.call<GrabResult>(f.b, "BEGIN");
    assert(held.ok);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const view = await f.call<View>(f.c, "GET");
    assertEquals(view.accepted.grab?.holder, f.bId);
    const denied = await f.call<GrabResult>(f.c, "BEGIN");
    assert(!denied.ok && denied.reason === "locked");
    await f.call(f.b, "END", pose(2));
    await f.wait(f.c, (value) => value.accepted.grab === null);
  } finally {
    await f.close();
  }
});

Deno.test("participants see each other's lasers and the holder's name", async () => {
  const f = await fixture(true, 300);
  try {
    await f.call(f.b, "NAME", "Bee");
    await f.call(f.c, "NAME", "Cee");
    assert((await f.call<GrabResult>(f.b, "BEGIN")).ok);
    const denied = await f.call<GrabResult>(f.c, "BEGIN");
    assert(!denied.ok && denied.reason === "locked");
    assertEquals(denied.holderName, "Bee");
    await f.call(f.b, "POINT", { at: [0.1, 0.2, 0], from: [0, 0, 0.5] });
    const seen = async (host: ActorId, count: number) => {
      for (let i = 0; i < 100; i++) {
        const list = await f.call<{ id: ActorId; name: string; at: number[] }[]>(host, "POINTERS");
        if (list.length === count) return list;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("pointers did not converge");
    };
    const atC = await seen(f.c, 1);
    assertEquals(atC[0].name, "Bee");
    assertEquals(atC[0].at, [0.1, 0.2, 0]);
    // Its own laser is not drawn back to the participant pointing.
    assertEquals(await f.call(f.b, "POINTERS"), []);
    // A leave clears it; a pointer left behind expires on its own.
    await f.call(f.b, "POINT", { at: null });
    await seen(f.c, 0);
    await f.call(f.b, "POINT", { at: [0, 0, 0] });
    await seen(f.c, 1);
    await new Promise((resolve) => setTimeout(resolve, 1400));
    assertEquals(await f.call(f.c, "POINTERS"), []);
    await f.call(f.b, "END", pose(1));
  } finally {
    await f.close();
  }
});
