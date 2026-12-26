/** Notices about screens shared in the instance, on both sides. */
import React from "react";
import { showHudMessage } from "../hudMessages.ts";
import { isWorldOriginKnown } from "../webxrShadowScene.ts";
import type { WorkspaceOutput } from "./workspaceDisplays.ts";

/** What a new shared screen's notice says, or null when it needs none (the user's own machine). */
export function shareNotice(output: WorkspaceOutput, positioned: boolean): string | null {
  const peer = output.household?.peer;
  if (!peer) return null;
  return positioned && output.worldPose
    ? `${peer} is sharing a screen`
    : `${peer} is sharing a screen: pick it as a display's feed`;
}

export function useShareNotices(outputs: readonly WorkspaceOutput[]): void {
  const told = React.useRef(new Set<string>());
  React.useEffect(() => {
    const ids = new Set(outputs.map((output) => output.id));
    for (const id of told.current) if (!ids.has(id)) told.current.delete(id);
    for (const output of outputs) {
      if (told.current.has(output.id)) continue;
      told.current.add(output.id);
      const text = shareNotice(output, isWorldOriginKnown());
      if (text) void showHudMessage({ id: `share-${output.id}`, icon: "🖥️", text, seconds: 8 });
    }
  }, [outputs]);
}

/** The user's own Share button: `name` is what they share now, or null when they stopped. */
export function noticeSharing(id: string, name: string | null): void {
  void showHudMessage({
    id: `sharing-${id}`,
    icon: "🖥️",
    text: name ? `Sharing ${name} with people you trust here` : "Stopped sharing",
  });
}
