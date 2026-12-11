/** The probe mod's settings page. */
import React from "react";
import { SettingCell, SettingsPage } from "@petplay/classes/environment/ui/settingsControls.tsx";

export default function ProbePage({ showGuides }: { showGuides: boolean; active: boolean }) {
  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell row={0} title="Probe Row" hint="Added by a mod" />
    </SettingsPage>
  );
}
