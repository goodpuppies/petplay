import {
  feedOfSharedScreen,
  remoteDisplayOutput,
  resolveDisplayFeedProvider,
} from "./remoteDisplayFeeds.ts";
Deno.test("remote feed identity survives a provider restart and never enables local input", () => {
  const health = {
    running: true,
    frames: 1,
    width: 1280,
    height: 720,
    feedId: "desktop",
    feedName: "Friend's desktop",
  };
  const first = remoteDisplayOutput("remoteMedia@first", health)!;
  const next = remoteDisplayOutput("remoteMedia@next", health)!;
  if (
    first.id !== next.id || first.overlayHostActor === next.overlayHostActor ||
    next.input !== "none" || next.crop.width !== 1
  ) throw Error("Bad remote feed routing/identity");
  if (
    remoteDisplayOutput("remoteMedia@first", { ...health, running: false }) !== null ||
    remoteDisplayOutput("remoteMedia@first", { ...health, frames: 0 }) !== null
  ) throw Error("Unavailable video advertised as connected");
});

Deno.test("an unavailable feed cannot briefly route to local desktop before graph reconciliation", () => {
  const missing = resolveDisplayFeedProvider(undefined, "local-host");
  if (missing.actor !== null || missing.acceptsMouse) {
    throw Error("Missing remote feed fell through to local input");
  }
  const output = remoteDisplayOutput("remote-host", {
    running: true,
    frames: 1,
    width: 1280,
    height: 720,
  })!;
  const remote = resolveDisplayFeedProvider(output, "local-host");
  if (remote.actor !== "remote-host" || remote.acceptsMouse) {
    throw Error("Remote feed routed locally");
  }
});

Deno.test("a household desktop shows nothing until it runs, then takes input on its machine", () => {
  const base = {
    id: "household:cachyos",
    name: "cachyos",
    priority: -1,
    logicalX: 0,
    logicalY: 0,
    logicalWidth: 1920,
    logicalHeight: 1080,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    household: { desktop: "cachyos", provider: "householdDesktops@a" },
  };
  const waiting = resolveDisplayFeedProvider({ ...base, input: "none" }, "local-host");
  if (waiting.actor !== null || waiting.acceptsMouse) {
    throw Error("A household desktop that is not running fell through to the local desktop");
  }
  const running = resolveDisplayFeedProvider(
    { ...base, overlayHostActor: "remoteMedia@b", inputActor: "desktopInput@c" },
    "local-host",
  );
  if (running.actor !== "remoteMedia@b" || !running.acceptsMouse) {
    throw Error("A running household desktop is not shown or takes no input");
  }
});

Deno.test("a screen shared in the instance finds its feed by sharer and screen", () => {
  const output = (id: string, household: Record<string, string>, more = {}) => ({
    id,
    name: id,
    priority: -1,
    logicalX: 0,
    logicalY: 0,
    logicalWidth: 1,
    logicalHeight: 1,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    household: { desktop: id, provider: "householdDesktops@a", ...household },
    ...more,
  });
  const outputs = [
    output("other", { source: "displayShare@b", screen: "DP-1" }),
    output("one", { source: "displayShare@a", screen: "DP-1" }),
    output("two", { source: "displayShare@a", screen: "DP-2" }),
    output("window", { source: "displayShare@a" }, { kind: "window" as const, windowId: "w" }),
  ];
  const find = (content: { share?: string; windowId?: string; name: string }) =>
    feedOfSharedScreen(outputs, content)?.id;
  const found = [
    find({ share: "displayShare@a", name: "DP-2" }),
    find({ share: "displayShare@a", name: "Notes", windowId: "w" }),
    find({ share: "displayShare@a", name: "DP-3" }),
    // From before v0.0.81.
    find({ name: "DP-1" }),
  ];
  if (JSON.stringify(found) !== JSON.stringify(["two", "window", undefined, undefined])) {
    throw Error(`Wrong feeds: ${JSON.stringify(found)}`);
  }
});
