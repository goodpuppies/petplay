/** What the instance menu (`instanceMenu.tsx`) shows, worked out from what PetPlay's actors answer. */
import type { PeerInfo } from "@petplay/petplay/peers.ts";
import { type PeerAbout, shortVersion } from "@petplay/classes/peerAbout.ts";
import type { PeerLink } from "@petplay/classes/peerLinks.ts";
import type { WorkspaceOutput } from "@petplay/classes/environment/workspaceDisplays.ts";
import { isNodeShared, type SpatialGraph } from "@petplay/classes/environment/spatialGraph.ts";
import { drawableText } from "@petplay/classes/environment/ui/text.tsx";

/** The parts of `peers`' `STATUS` used here. */
export type PeersStatus = {
  self: { userId: string; displayName: string } | null;
  worldName: string | null;
  instanceId: string | null;
  players: { userId: string; displayName: string }[];
  peers: Pick<
    PeerInfo,
    "actorId" | "personId" | "displayName" | "fingerprint" | "inInstance" | "trust" | "verifiedAt"
  >[];
};

export type InstancePerson = {
  key: string;
  personId: string;
  /** Their PetPlay; `null` for the user and for people without PetPlay. */
  actorId: string | null;
  fingerprint: string | null;
  name: string;
  hasPetPlay: boolean;
  /** `changed`: trusted before, with another PetPlay ID. */
  kind: "you" | "changed" | "pending" | "trusted" | "plain";
  link: PeerLink["state"];
  detail: string;
  /** Their PetPlay version and avatar GPS; empty while not known. */
  about: string;
};

export type InstanceShare =
  & { key: string; name: string; detail: string }
  & (
    | { own: true; nodeId: string }
    | { own: false; sound: { provider: string; machine: string } | null }
  );

export type InstanceMenu = {
  title: string;
  subtitle: string;
  /** Why `people` is empty or short, if it needs saying. */
  notice: { title: string; hint: string } | null;
  people: InstancePerson[];
  shares: InstanceShare[];
  /** Run Friends' Code, which is for the instance the user is in; null outside one. */
  friendsCode: boolean | null;
};

const ORDER: InstancePerson["kind"][] = ["you", "changed", "pending", "trusted", "plain"];

/** The font has no letters outside ASCII: a name made of only those would be an empty row. */
function shownName(name: string): string {
  const drawn = drawableText(name).replace(/[^\x20-\x7e]/g, "").trim();
  return drawn === "" ? "(name in other letters)" : name;
}

function linkDetail(link: PeerLink | undefined): string {
  if (!link) return "Trusted";
  const ping = link?.rttMs == null ? "" : `, ${link.rttMs} ms`;
  switch (link.state) {
    case "direct":
      return `Trusted, connected directly${ping}`;
    case "relay":
      return `Trusted, connected through a relay${ping}`;
    case "connecting":
      return `Trusted, connecting${ping}`;
    case "disconnected":
      return "Trusted, disconnected by you";
    default:
      return "Trusted, not connected";
  }
}

const GPS_TEXT = { works: "GPS on", silent: "GPS silent", missing: "no GPS" } as const;

function aboutText(about: PeerAbout | null | undefined): string {
  if (!about) return "";
  if (about.version == null) return "older version";
  const version = shortVersion(about.version);
  return about.avatarGps ? `${version}, ${GPS_TEXT[about.avatarGps]}` : version;
}

const connected = (link: PeerLink | undefined) =>
  link?.state === "direct" || link?.state === "relay";

export function menuPeople(status: PeersStatus, links: readonly PeerLink[]): InstancePerson[] {
  const linkOf = new Map(links.map((link) => [link.actorId as string, link]));
  // One row per person and PetPlay ID: two IDs for one person is somebody pretending.
  const byId = new Map<string, PeersStatus["peers"][number]>();
  for (const peer of status.peers) {
    if (!peer.inInstance || peer.trust === "not_in_instance") continue;
    const key = `${peer.personId}:${peer.fingerprint}`;
    const other = byId.get(key);
    // A PetPlay that restarted is known twice until its old self times out.
    const better = !other || (connected(linkOf.get(peer.actorId)) === connected(linkOf.get(other.actorId))
      ? peer.verifiedAt > other.verifiedAt
      : connected(linkOf.get(peer.actorId)));
    if (better) byId.set(key, peer);
  }
  const people: InstancePerson[] = [...byId].map(([key, peer]) => {
    const link = linkOf.get(peer.actorId);
    const ping = link?.rttMs == null ? "" : `, ${link.rttMs} ms`;
    const kind = peer.trust === "trusted"
      ? "trusted"
      : peer.trust === "key_mismatch"
      ? "changed"
      : "pending";
    return {
      key,
      personId: peer.personId,
      actorId: peer.actorId,
      fingerprint: peer.fingerprint,
      name: shownName(peer.displayName),
      hasPetPlay: true,
      kind,
      link: link?.state ?? "none",
      detail: kind === "trusted"
        ? linkDetail(link)
        : kind === "changed"
        ? `Their PetPlay ID changed${ping}`
        : `Not trusted yet${ping}`,
      about: kind === "trusted" && link?.state !== "disconnected" ? aboutText(link?.about) : "",
    };
  });
  const withPetPlay = new Set(people.map((person) => person.personId));
  const self = status.self;
  const players = self && !status.players.some((player) => player.userId === self.userId)
    ? [self, ...status.players]
    : status.players;
  for (const player of players) {
    const you = player.userId === self?.userId;
    if (!you && withPetPlay.has(player.userId)) continue;
    people.push({
      key: player.userId,
      personId: player.userId,
      actorId: null,
      fingerprint: null,
      name: shownName(player.displayName),
      hasPetPlay: you,
      kind: you ? "you" : "plain",
      link: "none",
      detail: you ? "You" : "",
      about: "",
    });
  }
  return people.sort((a, b) =>
    ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.name.localeCompare(b.name) ||
    a.key.localeCompare(b.key)
  );
}

export function menuShares(
  graph: SpatialGraph | null,
  outputs: readonly WorkspaceOutput[],
): InstanceShare[] {
  const own = Object.values(graph?.nodes ?? {}).flatMap((node): InstanceShare[] =>
    node.kind === "display" && isNodeShared(node)
      ? [{
        key: `own:${node.id}`,
        own: true,
        nodeId: node.id,
        name: node.workspaceOutputName ?? `Display ${node.ordinal}`,
        detail: node.shareSound ? "You share it with sound" : "You share it",
      }]
      : []
  );
  const others = outputs.flatMap((output): InstanceShare[] => {
    const from = output.household;
    // Without `peer` it is another computer of the user's own.
    if (!from?.peer) return [];
    const prefix = `${from.peer} · `;
    return [{
      key: output.id,
      own: false,
      name: output.kind === "window"
        ? output.name.startsWith(prefix) ? output.name.slice(prefix.length) : output.name
        : from.screen ?? "Desktop",
      detail: `From ${shownName(from.peer)}`,
      sound: from.sound ? { provider: from.provider, machine: from.sound } : null,
    }];
  }).sort((a, b) => a.detail.localeCompare(b.detail) || a.name.localeCompare(b.name));
  return [...own, ...others];
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function buildInstanceMenu({
  status,
  links,
  outputs,
  graph,
  multiplayer,
  friendsCode,
}: {
  /** `null` while there is no answer. */
  status: PeersStatus | null;
  links: readonly PeerLink[];
  outputs: readonly WorkspaceOutput[];
  graph: SpatialGraph | null;
  multiplayer: boolean;
  friendsCode: boolean;
}): InstanceMenu {
  const shares = menuShares(graph, outputs);
  if (!status) {
    const notice = { title: "Looking for people", hint: "This takes a moment" };
    return { title: "Instance", subtitle: "", notice, people: [], shares, friendsCode: null };
  }
  // PetPlays can be here without a VRChat world only in tests (`SIMULATEPEER`).
  const inWorld = status.instanceId != null;
  const people = inWorld || status.peers.length > 0 ? menuPeople(status, links) : [];
  const petplays = people.filter((person) => person.hasPetPlay).length;
  const notice = !multiplayer
    ? { title: "Multiplayer is off", hint: "Turn it on to meet other PetPlay users" }
    : !inWorld && people.length === 0
    ? { title: "You are not in a VRChat world", hint: "People show up here once you join one" }
    : people.every((person) => person.kind === "you")
    ? { title: "Nobody else is here", hint: "People show up here when they join" }
    : null;
  return {
    title: inWorld ? shownName(status.worldName ?? "VRChat world") : "Instance",
    subtitle: inWorld
      ? `${count(people.length, "person", "people")}, ${petplays} with PetPlay`
      : "",
    notice,
    people,
    shares,
    friendsCode: inWorld ? friendsCode : null,
  };
}

/** People without PetPlay on one line of the list. */
export const PLAIN_PER_LINE = 3;

/** The list's lines: one per person with PetPlay, and the others side by side. */
export function menuLines(people: readonly InstancePerson[]): InstancePerson[][] {
  const lines = people.filter((person) => person.kind !== "plain").map((person) => [person]);
  const plain = people.filter((person) => person.kind === "plain");
  for (let i = 0; i < plain.length; i += PLAIN_PER_LINE) {
    lines.push(plain.slice(i, i + PLAIN_PER_LINE));
  }
  return lines;
}

/** The first line in view of a list of `count` that shows `rows`. */
export const clampOffset = (offset: number, count: number, rows: number) =>
  Math.max(0, Math.min(offset, count - rows));

/** The first line in view with the middle of the scrollbar's thumb at `y`. */
export function barOffset(y: number, height: number, thumb: number, count: number, rows: number) {
  if (height <= thumb) return 0;
  const at = (y - thumb / 2) / (height - thumb);
  return clampOffset(Math.round(at * (count - rows)), count, rows);
}
