/**
 * The mod's settings page. The settings window imports this module in whichever worker draws it,
 * so it should only import UI code. Props: `showGuides` (layout guides on) and `active` (this page
 * is the one shown).
 *
 * A page is a `SettingsPage` (a fixed 2 × 6 grid) of `SettingCell`s, each holding one control
 * from `settingsControls.tsx`: `ToggleSetting`, `Choice`, `Slider`, `Buttons`, …
 */
import React, { useState } from "react";
import {
  Buttons,
  SettingCell,
  SettingsPage,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import { pushToast } from "@petplay/classes/environment/toastStore.ts";

export default function ExamplePage({ showGuides }: { showGuides: boolean; active: boolean }) {
  const [on, setOn] = useState(false);
  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell row={0} title="Example Row" hint="Added by the example mod" />
      <ToggleSetting
        row={1}
        title="A Switch"
        hint="Only this page remembers it"
        value={on}
        onChange={setOn}
      />
      <SettingCell row={2} title="A Button" hint="Shows a toast" controlCols={2}>
        <Buttons
          buttons={[{
            label: "HELLO",
            onClick: () => pushToast({ title: "Hello from the example mod" }),
          }]}
        />
      </SettingCell>
    </SettingsPage>
  );
}
