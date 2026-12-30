/**
 * How a CI branch build is named and described on GitHub Releases, shared by the publisher
 * (utils/publish-branch-build.ts, which runs with --no-config: keep this module import-free) and
 * the updater that reads them (classes/updater.ts).
 *
 * A branch build is a prerelease tagged `build-<branch slug>-<short sha>`. Its notes end with one
 * machine-readable comment, `<!-- petplay-build {"branch":…,"commit":…,…} -->`, which carries the
 * exact branch name (slugs are lossy) and commit.
 *
 * `base` in it is the mark that the published programs passed the base tests (utils/base-tests.ts):
 * with it, someone who switches to the build can also get out of it again. The updater offers only
 * branch builds that have it. It guards against broken builds, not against dishonest ones: whoever
 * can publish a build can write any mark.
 */

/**
 * Which base tests a build passed. A build marked with a lower number is not offered, so raise it
 * whenever `tests/playtest/base.ts` starts to check more; branches show up again once they have
 * merged that. `utils/base-tests.test.ts` notices when the tests change and this does not.
 */
export const BASE_TESTS_VERSION = 1;

/** The base tests a build passed, and the targets (`Deno.build.target`) of the programs that did. */
export type BaseTestsMark = { version: number; targets: string[] };

export function passedBaseTests(mark: BaseTestsMark | undefined, target: string): boolean {
  return mark != null && mark.version >= BASE_TESTS_VERSION && mark.targets.includes(target);
}

/** What `utils/base-tests.ts` writes for one program that passed. */
export type BaseTestsResult = { version: number; target: string; sha256: string; passed: string[] };

export const BRANCH_BUILD_TAG_PREFIX = "build-";

export type BranchBuildMetadata = {
  branch: string;
  commit: string;
  version?: string;
  /** The CI run that built it. */
  run?: string;
  base?: BaseTestsMark;
};

const METADATA_PATTERN = /<!--\s*petplay-build\s+(\{.*?\})\s*-->/s;

export function branchSlug(branch: string): string {
  const slug = branch.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return slug.slice(0, 48).replace(/[-.]+$/, "") || "branch";
}

export function branchBuildTag(branch: string, commit: string): string {
  return `${BRANCH_BUILD_TAG_PREFIX}${branchSlug(branch)}-${commit.slice(0, 7)}`;
}

export function formatBuildMetadata(metadata: BranchBuildMetadata): string {
  return `<!-- petplay-build ${JSON.stringify(metadata)} -->`;
}

export function parseBuildMetadata(body: string | null | undefined): BranchBuildMetadata | null {
  const match = body?.match(METADATA_PATTERN);
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]!) as Partial<BranchBuildMetadata>;
    if (typeof value.branch !== "string" || typeof value.commit !== "string") return null;
    return {
      branch: value.branch,
      commit: value.commit,
      version: typeof value.version === "string" ? value.version : undefined,
      run: typeof value.run === "string" ? value.run : undefined,
      base: parseMark(value.base),
    };
  } catch {
    return null;
  }
}

function parseMark(value: unknown): BaseTestsMark | undefined {
  const { version, targets } = (value ?? {}) as Partial<BaseTestsMark>;
  if (typeof version !== "number" || !Array.isArray(targets)) return undefined;
  return { version, targets: targets.filter((target) => typeof target === "string") };
}
