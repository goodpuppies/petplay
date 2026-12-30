/**
 * Settings → Install → Update Channel: every channel with a build, searched by typing, in place of
 * the page. Picking one only follows it; installing is the page's Updates row. Branches without a
 * build that passed the base tests are only named, at the end.
 */
import React, { useMemo } from "react";
import { type BuildCandidate, releaseRepo } from "../../updater.ts";
import { Cell, Grid } from "./grid.tsx";
import { Icon } from "./icons.tsx";
import { ScrollList } from "./scrollList.tsx";
import { SearchField, useSearch } from "./searchField.tsx";
import {
  Buttons,
  CellText,
  HINT_SIZE,
  SettingCell,
  SETTINGS_PAGE_COLS,
  SETTINGS_PAGE_ROWS,
  SettingsPage,
  TITLE_SIZE,
} from "./settingsControls.tsx";
import { SettingsPageContext } from "./settingsSearch.ts";
import { COLOR, INNER_GAP } from "./tokens.ts";
import {
  channelEntries,
  type ChannelEntry,
  hiddenChannels,
  searchChannels,
} from "./updateChannels.ts";

const TOP_COLS = 10;
const LINE_COLS = 7;
const UNTESTED = "No build has passed the basic tests";

function ChannelLine({ row, entry, noBuild, onClick }: {
  row: number;
  entry: ChannelEntry;
  noBuild: string;
  onClick: () => void;
}) {
  const { current } = entry;
  const details = [entry.repo, entry.build ?? (entry.untested ? UNTESTED : noBuild)].filter(Boolean)
    .join(" · ");
  return (
    <Cell
      col={0}
      row={row}
      surface={current ? "accent" : "tile"}
      hoverGrow={false}
      onClick={onClick}
    >
      <Grid cols={LINE_COLS} rows={1} padding={INNER_GAP} gap={INNER_GAP / 2}>
        <Cell
          col={0}
          row={0}
          colSpan={current ? LINE_COLS - 1 : LINE_COLS}
          alignItems="flex-start"
          paddingX={12}
          gap={6}
        >
          <CellText fontSize={TITLE_SIZE} inset={12} color={current ? COLOR.onAccent : COLOR.ink}>
            {entry.name}
          </CellText>
          {details !== "" && (
            <CellText
              fontSize={HINT_SIZE}
              inset={12}
              color={current ? COLOR.onAccent : COLOR.inkSoft}
            >
              {details}
            </CellText>
          )}
        </Cell>
        {current && (
          <Cell col={LINE_COLS - 1} row={0}>
            <CellText color={COLOR.onAccent}>Current</CellText>
          </Cell>
        )}
      </Grid>
    </Cell>
  );
}

/** Not a button, so it has no tile. */
function HiddenLine({ row, names }: { row: number; names: readonly string[] }) {
  return (
    <Cell col={0} row={row} alignItems="flex-start" paddingX={INNER_GAP + 12} gap={6}>
      <CellText fontSize={TITLE_SIZE} inset={INNER_GAP + 12} color={COLOR.inkSoft}>
        {`Hidden: ${names.join(", ")}`}
      </CellText>
      <CellText fontSize={HINT_SIZE} inset={INNER_GAP + 12} color={COLOR.inkSoft}>
        {UNTESTED}
      </CellText>
    </Cell>
  );
}

export function UpdateChannelPicker({
  builds,
  current,
  loading,
  error,
  showGuides,
  onRefresh,
  onPick,
  onClose,
}: {
  /** The last listing; null before the first. */
  builds: readonly BuildCandidate[] | null;
  current: string;
  loading: boolean;
  /** Why the last listing is incomplete. */
  error: string | null;
  showGuides: boolean;
  onRefresh: () => void;
  onPick: (channel: string) => void;
  onClose: () => void;
}) {
  const mainRepo = releaseRepo();
  const entries = useMemo(
    () => channelEntries(builds ?? [], current, mainRepo),
    [builds, current, mainRepo],
  );
  const search = useSearch(() => {
    if (query.trim() !== "" && shown[0]) onPick(shown[0].id);
  });
  const query = search.query ?? "";
  const shown = useMemo(
    () => searchChannels(entries, query, mainRepo),
    [entries, query, mainRepo],
  );
  const hidden = useMemo(
    () => hiddenChannels(builds ?? [], current, query, mainRepo),
    [builds, current, query, mainRepo],
  );
  const lines = Math.max(1, shown.length);
  const notice = loading && builds == null
    ? { title: "Loading channels", hint: "" }
    : !loading && error != null
    ? {
      title: builds?.length ? "Could not load all channels" : "Could not load channels",
      hint: error,
      retry: true,
    }
    : null;
  // Until a listing is complete, a channel missing from it may still have a build.
  const noBuild = loading || error != null || builds == null ? "" : "No build available";
  const rows = SETTINGS_PAGE_ROWS - 1 - (notice ? 1 : 0);
  return (
    // None of this is a setting for the window's search to find.
    <SettingsPageContext.Provider value={null}>
      <SettingsPage showGuides={showGuides}>
        <Cell col={0} row={0} colSpan={SETTINGS_PAGE_COLS}>
          <Grid cols={TOP_COLS} rows={1} padding={0} gap={INNER_GAP}>
            <Cell col={0} row={0} surface="tile" onClick={onClose}>
              <Icon name="arrow_back" size={28} color={COLOR.ink} />
            </Cell>
            <Cell col={1} row={0} colSpan={TOP_COLS - 2}>
              <SearchField
                search={search}
                placeholder="Search update channels"
                cols={8}
                surface="tile"
              />
            </Cell>
            <Cell
              col={TOP_COLS - 1}
              row={0}
              surface="tile"
              disabled={loading}
              onClick={loading ? undefined : onRefresh}
            >
              <Icon name="refresh" size={28} color={loading ? COLOR.inkDim : COLOR.ink} />
            </Cell>
          </Grid>
        </Cell>
        <Cell col={0} row={1} colSpan={SETTINGS_PAGE_COLS} rowSpan={rows}>
          <ScrollList
            active
            list={query}
            count={lines + (hidden.length > 0 ? 1 : 0)}
            rows={rows}
            line={(index, row) => {
              if (index === lines) return <HiddenLine key="hidden" row={row} names={hidden} />;
              const entry = shown[index];
              return entry
                ? (
                  <ChannelLine
                    key={entry.id}
                    row={row}
                    entry={entry}
                    noBuild={noBuild}
                    onClick={() => entry.current ? onClose() : onPick(entry.id)}
                  />
                )
                : (
                  <Cell key="none" col={0} row={row}>
                    <CellText fontSize={TITLE_SIZE} color={COLOR.inkSoft}>No matches</CellText>
                  </Cell>
                );
            }}
          />
        </Cell>
        {notice && (
          <SettingCell
            row={SETTINGS_PAGE_ROWS - 1}
            title={notice.title}
            hint={notice.hint}
            hintTone="danger"
            controlCols={2}
          >
            {notice.retry && <Buttons buttons={[{ label: "RETRY", onClick: onRefresh }]} />}
          </SettingCell>
        )}
      </SettingsPage>
    </SettingsPageContext.Provider>
  );
}
