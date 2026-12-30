/** The entries of the update channel picker (`updateChannelPicker.tsx`), and searching them. */
import { type BuildCandidate, parseChannel, STABLE_CHANNEL } from "../../updater.ts";

export type ChannelEntry = {
  id: string;
  name: string;
  /** Where the branch is, when that is not PetPlay's own repo. */
  repo: string | null;
  /** The newest build's version, commit and date; null without a build. */
  build: string | null;
  current: boolean;
};

export function channelName(channel: string): string {
  return parseChannel(channel)?.branch ?? channel;
}

export function channelRepo(channel: string, mainRepo: string): string | null {
  const repo = parseChannel(channel)?.repo;
  return repo == null || repo === mainRepo ? null : repo;
}

/** "v0.0.89-90-gc82cde5 · 30 Dec 2026, 11:59". */
export function buildDetails(build: BuildCandidate): string {
  const commit = build.commit?.slice(0, 7);
  const date = new Date(build.publishedAt ?? "");
  return [
    build.version,
    // A version between two releases has its commit in it.
    commit && !build.version.includes(commit) ? commit : null,
    Number.isNaN(date.getTime()) ? null : date.toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
  ].filter(Boolean).join(" · ");
}

/** Stable, the channel in use (also when no build of it is listed), then the others as listed. */
export function channelEntries(
  listed: readonly BuildCandidate[],
  current: string,
  mainRepo: string,
): ChannelEntry[] {
  const builds = new Map(listed.map((build) => [build.channel, build]));
  const ids = [STABLE_CHANNEL, current, ...builds.keys()];
  return [...new Set(ids)].map((id) => {
    const build = builds.get(id);
    return {
      id,
      name: channelName(id),
      repo: channelRepo(id, mainRepo),
      build: build ? buildDetails(build) : null,
      current: id === current,
    };
  });
}

/** The entries with every word of `query` in their branch or repo, those named like it first. */
export function searchChannels(
  entries: readonly ChannelEntry[],
  query: string,
  mainRepo: string,
): ChannelEntry[] {
  const wanted = query.trim().toLowerCase();
  if (wanted === "") return [...entries];
  const words = wanted.split(/\s+/);
  const rank = (entry: ChannelEntry) => {
    const name = entry.name.toLowerCase();
    return name === wanted ? 0 : name.startsWith(wanted) ? 1 : name.includes(wanted) ? 2 : 3;
  };
  return entries
    .filter((entry) => {
      const text = `${entry.repo ?? mainRepo}#${entry.name}`.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort((a, b) => rank(a) - rank(b));
}

/** The builds to show after a listing: what it could not read stays as it was. */
export function mergeListing(
  before: readonly BuildCandidate[],
  listing: { channels: readonly BuildCandidate[]; warnings: readonly string[] },
): BuildCandidate[] {
  if (listing.warnings.length === 0) return [...listing.channels];
  const read = new Set(listing.channels.map((build) => build.channel));
  return [...listing.channels, ...before.filter((build) => !read.has(build.channel))];
}
