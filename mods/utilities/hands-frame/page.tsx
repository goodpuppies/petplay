/** Settings, Hands Frame. */
import React, { useEffect, useState } from "react";
import { SettingsPage, ToggleSetting } from "@petplay/classes/environment/ui/settingsControls.tsx";
import { getAgentReplBaseUrl } from "@petplay/classes/utils.ts";
import { DEFAULT_CONFIG, type HandsFrameConfig } from "./config.ts";

async function send(type: string, payload: unknown = null): Promise<HandsFrameConfig | null> {
  try {
    const res = await fetch(`${getAgentReplBaseUrl()}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "hands_frame", type, payload, reply: true }),
    });
    const body = await res.json();
    return body?.ok ? body.result as HandsFrameConfig : null;
  } catch {
    return null;
  }
}

export default function HandsFramePage(
  { showGuides, active }: { showGuides: boolean; active: boolean },
) {
  const [config, setConfig] = useState(DEFAULT_CONFIG);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    void send("GETCONFIG").then((next) => alive && next && setConfig(next));
    return () => {
      alive = false;
    };
  }, [active]);
  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting
        row={0}
        title="Copy automatically"
        hint="Every picture goes on the clipboard"
        value={config.copyAutomatically}
        onChange={(copyAutomatically) => {
          setConfig({ ...config, copyAutomatically });
          void send("UPDATECONFIG", { copyAutomatically }).then((next) => next && setConfig(next));
        }}
      />
    </SettingsPage>
  );
}
