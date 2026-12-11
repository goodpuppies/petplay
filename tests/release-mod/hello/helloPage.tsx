/** The mod's settings page: TSX and a bare `react` import, resolved by the compiled binary. */
import React from "react";
import { Grid } from "@petplay/classes/environment/ui/grid.tsx";
import { GAP } from "@petplay/classes/environment/ui/tokens.ts";
import { SettingRow } from "@petplay/classes/environment/ui/settingsWindow.tsx";

export default function HelloPage({ showGuides }: { showGuides: boolean; active: boolean }) {
  return (
    <Grid cols={1} rows={4} gap={GAP} padding={0} showGuides={showGuides}>
      <SettingRow row={0} title="Hello Row" description="Added by a user mod">{null}</SettingRow>
    </Grid>
  );
}
