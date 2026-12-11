/**
 * The mod's settings page. The settings window imports this module in whichever worker draws it,
 * so it should only import UI code. Props: `showGuides` (layout guides on) and `active` (this page
 * is the one shown).
 */
import React from "react";
import { Grid } from "@petplay/classes/environment/ui/grid.tsx";
import { GAP } from "@petplay/classes/environment/ui/tokens.ts";
import { SettingRow } from "@petplay/classes/environment/ui/settingsWindow.tsx";

export default function ExamplePage({ showGuides }: { showGuides: boolean; active: boolean }) {
  return (
    <Grid cols={1} rows={4} gap={GAP} padding={0} showGuides={showGuides}>
      <SettingRow row={0} title="Example Row" description="Added by the example mod">
        {null}
      </SettingRow>
    </Grid>
  );
}
