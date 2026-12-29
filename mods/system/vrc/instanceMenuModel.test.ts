import { assertEquals } from "@std/assert";
import type { PeerLink } from "../../../classes/peerLinks.ts";
import type { ActorId } from "../../../submodules/stageforge/mod.ts";
import type { WorkspaceOutput } from "../../../classes/environment/workspaceDisplays.ts";
import type { SpatialGraph } from "../../../classes/environment/spatialGraph.ts";
import {
  barOffset,
  buildInstanceMenu,
  clampOffset,
  menuLines,
  menuPeople,
  menuShares,
  type PeersStatus,
} from "./instanceMenuModel.ts";

const player = (id: string, displayName: string) => ({ userId: `vrchat:usr_${id}`, displayName });
const peer = (
  id: string,
  displayName: string,
  trust: PeersStatus["peers"][number]["trust"],
  more: Partial<PeersStatus["peers"][number]> = {},
): PeersStatus["peers"][number] => ({
  actorId: `peers@${id}` as ActorId,
  personId: `vrchat:usr_${id}`,
  displayName,
  fingerprint: `key-${id}`,
  inInstance: true,
  trust,
  verifiedAt: "2026-12-26T10:00:00Z",
  ...more,
});
const link = (id: string, state: PeerLink["state"], rttMs: number | null = null): PeerLink => ({
  actorId: `peers@${id}`,
  personId: `vrchat:usr_${id}`,
  shareActor: null,
  about: null,
  state,
  rttMs,
});
const world = (peers: PeersStatus["peers"], players = [player("me", "Me")]): PeersStatus => ({
  self: player("me", "Me"),
  worldName: "The Den",
  instanceId: "wrld_1:1",
  players,
  peers,
});
const summary = (status: PeersStatus, links: PeerLink[] = []) =>
  menuPeople(status, links).map((p) => [p.name, p.kind, p.hasPetPlay, p.detail]);

Deno.test("menuPeople: the user first, then PetPlay users, then everyone else", () => {
  assertEquals(
    summary(
      world([
        peer("t", "Tess", "trusted"),
        peer("p", "Pia", "pending"),
        peer("c", "Cleo", "key_mismatch"),
        peer("x", "Xen", "not_in_instance", { inInstance: false }),
      ], [
        player("a", "Ann"),
        player("t", "Tess"),
        player("p", "Pia"),
        player("c", "Cleo"),
        player("me", "Me"),
      ]),
      [link("t", "direct", 23), link("p", "none", 90), link("c", "none")],
    ),
    [
      ["Me", "you", true, "You"],
      ["Cleo", "changed", true, "Their PetPlay ID changed"],
      ["Pia", "pending", true, "Not trusted yet, 90 ms"],
      ["Tess", "trusted", true, "Trusted, connected directly, 23 ms"],
      ["Ann", "plain", false, ""],
    ],
  );
});

Deno.test("menuPeople: each way of being connected", () => {
  const detail = (links: PeerLink[]) =>
    menuPeople(world([peer("t", "Tess", "trusted")]), links)[1]!.detail;
  assertEquals(detail([link("t", "relay", 80)]), "Trusted, connected through a relay, 80 ms");
  assertEquals(detail([link("t", "connecting")]), "Trusted, connecting");
  assertEquals(detail([link("t", "disconnected")]), "Trusted, disconnected by you");
  assertEquals(detail([link("t", "none")]), "Trusted, not connected");
  assertEquals(detail([]), "Trusted");
});

Deno.test("menuPeople: the version and avatar GPS of people linked to", () => {
  const about = (about: PeerLink["about"], state: PeerLink["state"] = "direct") =>
    menuPeople(world([peer("t", "Tess", "trusted")]), [{ ...link("t", state), about }])[1]!.about;
  assertEquals(about({ version: "v0.0.89", avatarGps: "works" }), "v0.0.89, GPS on");
  assertEquals(about({ version: "v0.0.89-2-gabc1234", avatarGps: "missing" }), "v0.0.89+2, no GPS");
  assertEquals(about({ version: "v0.0.89", avatarGps: "silent" }), "v0.0.89, GPS silent");
  assertEquals(about({ version: "v0.0.89", avatarGps: null }), "v0.0.89");
  assertEquals(about({ version: null, avatarGps: null }), "older version");
  assertEquals(about(null), "");
  assertEquals(about({ version: "v0.0.89", avatarGps: "works" }, "disconnected"), "");
});

Deno.test("menuPeople: a restarted PetPlay is one row, a second ID for a person is another", () => {
  const status = world([
    peer("t", "Tess", "trusted", { actorId: "peers@old" as ActorId }),
    peer("t", "Tess", "trusted", {
      actorId: "peers@new" as ActorId,
      verifiedAt: "2026-12-26T11:00:00Z",
    }),
    peer("t", "Tess", "key_mismatch", { actorId: "peers@fake" as ActorId, fingerprint: "other" }),
  ]);
  const actors = (links: PeerLink[]) => menuPeople(status, links).map((p) => p.actorId);
  assertEquals(actors([]), [null, "peers@fake", "peers@new"]);
  // The connected one, even if it is the older.
  assertEquals(actors([link("old", "direct", 5)]), [null, "peers@fake", "peers@old"]);
});

Deno.test("menuPeople: a name the font cannot draw still makes a row", () => {
  assertEquals(
    summary(world([], [player("me", "Me"), player("a", "ねこ"), player("b", "ねこ cat")])).slice(1)
      .map(([name]) => name).sort(),
    ["(name in other letters)", "ねこ cat"],
  );
});

const nothing = { links: [], outputs: [], graph: null, multiplayer: true, friendsCode: true };

Deno.test("buildInstanceMenu: what it says when there is nobody to show", () => {
  const notice = (status: PeersStatus | null, multiplayer = true) =>
    buildInstanceMenu({ ...nothing, status, multiplayer }).notice?.title ?? null;
  const nowhere = { self: null, worldName: null, instanceId: null, players: [], peers: [] };
  assertEquals(notice(null), "Looking for people");
  assertEquals(notice(nowhere), "You are not in a VRChat world");
  assertEquals(notice(nowhere, false), "Multiplayer is off");
  assertEquals(notice(world([])), "Nobody else is here");
  assertEquals(notice(world([], [player("me", "Me"), player("a", "Ann")])), null);
  assertEquals(notice(world([], [player("a", "Ann")]), false), "Multiplayer is off");
});

Deno.test("buildInstanceMenu: the world and how many have PetPlay", () => {
  const menu = buildInstanceMenu({
    ...nothing,
    status: world([peer("t", "Tess", "trusted")], [player("me", "Me"), player("a", "Ann")]),
  });
  assertEquals([menu.title, menu.subtitle], ["The Den", "3 people, 2 with PetPlay"]);
});

Deno.test("buildInstanceMenu: Run Friends' Code is only there in an instance", () => {
  const code = (status: PeersStatus | null) =>
    buildInstanceMenu({ ...nothing, status }).friendsCode;
  assertEquals(code(null), null);
  assertEquals(code({ ...world([]), instanceId: null }), null);
  assertEquals(code(world([])), true);
});

Deno.test("menuShares: the user's shared displays, then others' by person", () => {
  const graph = {
    nodes: {
      a: { id: "a", kind: "display", ordinal: 1, workspaceOutputName: "DP-1", shared: true },
      b: { id: "b", kind: "display", ordinal: 2, workspaceOutputName: "DP-2" },
      c: { id: "c", kind: "display", ordinal: 3, instanceShared: true, shareSound: true },
    },
  } as unknown as SpatialGraph;
  const output = (id: string, name: string, more: object, kind?: "window") =>
    ({
      id,
      name,
      kind,
      household: { desktop: id, provider: "householdDesktops@1", ...more },
    }) as unknown as WorkspaceOutput;
  const shares = menuShares(graph, [
    output("2", "Tess · Notes", { peer: "Tess" }, "window"),
    output("1", "Bo1", { peer: "Bo", screen: "DISPLAY1", sound: "Bo" }),
    output("3", "laptop1", { screen: "DP-1" }),
  ]);
  assertEquals(shares.map((s) => [s.name, s.detail, s.own]), [
    ["DP-1", "You share it", true],
    ["Display 3", "You share it with sound", true],
    ["DISPLAY1", "From Bo", false],
    ["Notes", "From Tess", false],
  ]);
  assertEquals(shares.map((s) => s.own ? null : s.sound), [
    null,
    null,
    { provider: "householdDesktops@1", machine: "Bo" },
    null,
  ]);
});

Deno.test("menuLines: a line each with PetPlay, the others three to a line", () => {
  const status = world([peer("t", "Tess", "trusted")], [
    player("me", "Me"),
    ...["A", "B", "C", "D"].map((name) => player(name, name)),
  ]);
  assertEquals(
    menuLines(menuPeople(status, [])).map((line) => line.map((person) => person.name)),
    [["Me"], ["Tess"], ["A", "B", "C"], ["D"]],
  );
});

Deno.test("scrolling stops at both ends, and the bar reaches them", () => {
  assertEquals([-1, 3, 99].map((at) => clampOffset(at, 20, 11)), [0, 3, 9]);
  assertEquals(clampOffset(4, 5, 11), 0);
  // A bar of 100 with a thumb of 20: its middle goes from 10 to 90.
  assertEquals([0, 10, 50, 90, 100].map((y) => barOffset(y, 100, 20, 21, 11)), [0, 0, 5, 10, 10]);
  assertEquals(barOffset(5, 20, 20, 21, 11), 0);
});
