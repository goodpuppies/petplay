import React from "react";
import { SpatialAudioProvider } from "@petplay/classes/environment/spatialAudio.tsx";
import { Hud } from "./hud.tsx";
import { SpatialMessages } from "./spatial.tsx";

export function HudMessagesOverlay() {
  return (
    <SpatialAudioProvider>
      <Hud />
      <SpatialMessages />
    </SpatialAudioProvider>
  );
}
