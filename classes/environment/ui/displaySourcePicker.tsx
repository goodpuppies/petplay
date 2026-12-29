/**
 * What a display shows, picked on the display itself: a card for every screen, shared screen and
 * window, over the whole panel. This machine's own screens and windows have a small picture, taken
 * when their card shows and not again while it does.
 */
import React from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { Container } from "../../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { measureMsdfTextNow } from "../../../submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { drawableText, Text } from "./text.tsx";
import { Icon } from "./icons.tsx";
import { UiImage } from "./image.tsx";
import { Cell, Grid, useCellRect } from "./grid.tsx";
import { wrapLinesSync } from "./wrapText.ts";
import { COLOR, RADIUS } from "./tokens.ts";

export type DisplaySource = {
  id: string;
  /** Windows are listed apart from screens, on cards half as high. */
  kind: "screen" | "window";
  title: string;
  /** Under the title: the app, or who shares it. */
  detail?: string;
  /** What to ask for its picture by; without it there is none. */
  preview?: { id: string; output?: string };
};

/** A picture for a card: a PNG file and its size. */
export type SourcePicture = { path: string; width: number; height: number };
/** Asks for a source's picture; `last` gives the previous one at once, null when there is none. */
export type LoadPicture = (
  source: { id: string; output?: string },
  last: boolean,
) => Promise<SourcePicture | null>;

/** The outputs' fields a card is made from (`WorkspaceOutput`). */
export type SourceOutput = {
  id: string;
  name: string;
  title?: string;
  app?: string;
  kind?: "monitor" | "window";
  minimized?: boolean;
  local?: boolean;
  notCaptured?: boolean;
  overlayHostActor?: string;
  household?: { machine?: string };
};

/** Cards in the order they are shown: this machine's own, then what others share. */
export function displaySources(outputs: readonly SourceOutput[]): DisplaySource[] {
  const own: DisplaySource[] = [];
  const shared: DisplaySource[] = [];
  for (const output of outputs) {
    const { id } = output;
    const title = output.title || output.name;
    const kind = output.kind === "window" ? "window" : "screen";
    if (output.local) {
      const details = [output.app, output.minimized ? "Minimized" : ""].filter(Boolean);
      own.push({
        id,
        kind,
        title,
        detail: details.join(", "),
        ...(output.minimized ? {} : { preview: { id } }),
      });
    } else if (output.household || output.overlayHostActor) {
      const from = output.household?.machine;
      shared.push({ id, kind, title, detail: from ? `Shared by ${from}` : "Shared" });
    } else {
      own.push({
        id,
        kind,
        title,
        ...(output.notCaptured
          ? { detail: "Not captured" }
          : { preview: { id, output: output.name } }),
      });
    }
  }
  return [...own, ...shared];
}

const PICKER_GAP = 12;
const PICKER_PADDING = 16;
/** Smallest picker that still reads. A smaller display's cards shrink with it. */
const MIN_WIDTH = 430;
const MIN_HEIGHT = 360;
const CARD_WIDTH = 205;
/** Least height of a window's card. A screen's is two of them and the gap between. */
const ROW_HEIGHT = 60;
const MAX_ROWS = 12;
/** The windows' heading, which also sets them apart from the screens above. */
const HEADING = 30;

/**
 * The picker's size in pixels and its cards, for a panel of `width` x `height` metres drawn
 * `scale` times that. Cards keep their size on a display scaled down, so fewer fit on a page.
 */
export function pickerLayout(
  width: number,
  height: number,
  scale: number,
  count: { screens: number; windows: number },
) {
  const shown = Math.min(
    1,
    Math.max(scale, MIN_WIDTH / (width * 1000), MIN_HEIGHT / (height * 1000)),
  );
  const px = { width: Math.round(width * 1000 * shown), height: Math.round(height * 1000 * shown) };
  const cols = Math.min(4, Math.max(2, Math.floor(px.width / CARD_WIDTH)));
  const split = count.screens > 0 && count.windows > 0;
  const space = px.height - PICKER_PADDING * 2 - (split ? HEADING : 0);
  const rows = Math.min(
    MAX_ROWS,
    Math.max(2, Math.floor((space + PICKER_GAP) / (ROW_HEIGHT + PICKER_GAP))),
  );
  const rowHeight = Math.floor((space - PICKER_GAP * (rows - 1)) / rows);
  // Screens leave the windows two rows at least.
  const screenRows = Math.min(
    Math.ceil(count.screens / cols),
    Math.max(1, Math.floor((rows - (split ? 2 : 0)) / 2)),
  );
  return {
    ...px,
    pixelSize: 0.001 / shown,
    cols,
    rowHeight,
    screenRows,
    windowRows: count.windows > 0 ? rows - screenRows * 2 : 0,
  };
}

/** What `places` show on `page`; a list with fewer pages than the other starts over. */
function pageOf<T>(sources: readonly T[], places: number, page: number) {
  const size = Math.max(1, places);
  const pages = Math.max(1, Math.ceil(sources.length / size));
  const at = (page % pages) * size;
  return { shown: sources.slice(at, at + size), pages };
}

/**
 * The screens and windows on `page`. When there are more, the last place goes to the "next page"
 * button: the windows' last, or the screens' without windows.
 */
export function pickerPage<T>(
  sources: { screens: readonly T[]; windows: readonly T[] },
  places: { screens: number; windows: number },
  page: number,
) {
  const next = sources.screens.length > places.screens || sources.windows.length > places.windows
    ? 1
    : 0;
  const amongWindows = places.windows > 0;
  const screens = pageOf(sources.screens, places.screens - (amongWindows ? 0 : next), page);
  const windows = pageOf(sources.windows, places.windows - (amongWindows ? next : 0), page);
  const pages = Math.max(screens.pages, windows.pages);
  return { screens: screens.shown, windows: windows.shown, page: page % pages, pages };
}

const PICTURE_INSET = 12;
const TITLE_SIZE = 20;
const DETAIL_SIZE = 16;
const TEXT_GAP = 6;
const CARD_PADDING = 16;
const CARD_PADDING_Y = 12;

function measure(line: string): number {
  return measureMsdfTextNow(line, TITLE_SIZE)?.width ?? 0;
}

type CardProps = {
  source: DisplaySource;
  /** Undefined while it is on its way, null when there is none. */
  picture: SourcePicture | null | undefined;
  selected: boolean;
};

const WINDOW_TITLE_SIZE = 16;
const WINDOW_DETAIL_SIZE = 14;
const WINDOW_INSET = 8;

/** Half as high as a screen's card, so its picture is beside the title. */
function WindowCardContent({ source, picture, selected }: CardProps) {
  const rect = useCellRect();
  if (!rect) return null;
  const ink = selected ? COLOR.onAccent : COLOR.ink;
  const boxWidth = Math.round((rect.width - WINDOW_INSET * 3) * 0.44);
  const boxHeight = rect.height - WINDOW_INSET * 2;
  const fit = picture ? Math.min(boxWidth / picture.width, boxHeight / picture.height) : 0;
  const pictureWidth = picture ? Math.round(picture.width * fit) : 0;
  const pictureHeight = picture ? Math.round(picture.height * fit) : 0;
  const beside = picture !== null;
  const left = beside ? boxWidth + WINDOW_INSET * 2 : CARD_PADDING;
  const textWidth = rect.width - left - WINDOW_INSET;
  const wrapped = (text: string, lines: number, size: number) =>
    wrapLinesSync(
      drawableText(text),
      textWidth,
      lines,
      (line) => measure(line) * size / TITLE_SIZE,
    );
  return (
    <>
      {picture && (
        <UiImage
          key={picture.path}
          texture={`file:${picture.path}`}
          width={pictureWidth}
          height={pictureHeight}
          radius={8}
          fit="stretch"
          positionLeft={Math.round(WINDOW_INSET + (boxWidth - pictureWidth) / 2)}
          positionTop={Math.round(WINDOW_INSET + (boxHeight - pictureHeight) / 2)}
        />
      )}
      {picture === undefined && (
        <Container
          pointerEvents="none"
          positionType="absolute"
          positionLeft={WINDOW_INSET}
          positionTop={WINDOW_INSET}
          width={boxWidth}
          height={boxHeight}
          alignItems="center"
          justifyContent="center"
        >
          <Icon name="desktop_windows" size={28} color={ink} />
        </Container>
      )}
      <Container
        pointerEvents="none"
        positionType="absolute"
        positionLeft={left}
        positionTop={0}
        width={textWidth}
        height={rect.height}
        flexDirection="column"
        alignItems="flex-start"
        justifyContent="center"
        gap={4}
      >
        <Text color={ink} fontSize={WINDOW_TITLE_SIZE}>
          {wrapped(source.title, beside ? 2 : 1, WINDOW_TITLE_SIZE)}
        </Text>
        {/* With a picture there is only room for the title. */}
        {!beside && source.detail && (
          <Text color={selected ? COLOR.onAccent : COLOR.inkSoft} fontSize={WINDOW_DETAIL_SIZE}>
            {wrapped(source.detail, 1, WINDOW_DETAIL_SIZE)}
          </Text>
        )}
      </Container>
    </>
  );
}

function ScreenCardContent({ source, picture, selected }: CardProps) {
  const rect = useCellRect();
  if (!rect) return null;
  const textWidth = rect.width - CARD_PADDING * 2;
  const ink = selected ? COLOR.onAccent : COLOR.ink;
  const title = drawableText(source.title);
  const detail = source.detail ? drawableText(source.detail) : "";
  const textHeight = TITLE_SIZE * 1.2 + (detail !== "" ? DETAIL_SIZE * 1.2 + TEXT_GAP : 0);
  const boxWidth = rect.width - PICTURE_INSET * 2;
  const boxHeight = rect.height - PICTURE_INSET - CARD_PADDING_Y - textHeight - 8;
  const fit = picture ? Math.min(boxWidth / picture.width, boxHeight / picture.height) : 0;
  const width = picture ? Math.round(picture.width * fit) : 0;
  const height = picture ? Math.round(picture.height * fit) : 0;
  return (
    <>
      {picture === undefined && (
        <Container
          pointerEvents="none"
          positionType="absolute"
          positionLeft={PICTURE_INSET}
          positionTop={PICTURE_INSET}
          width={boxWidth}
          height={boxHeight}
          alignItems="center"
          justifyContent="center"
        >
          <Icon
            name={source.preview?.output ? "monitor" : "desktop_windows"}
            size={36}
            color={ink}
          />
        </Container>
      )}
      {picture && (
        <UiImage
          key={picture.path}
          texture={`file:${picture.path}`}
          width={width}
          height={height}
          radius={10}
          fit="stretch"
          positionLeft={Math.round((rect.width - width) / 2)}
          positionTop={Math.round(PICTURE_INSET + (boxHeight - height) / 2)}
        />
      )}
      <Text color={ink} fontSize={TITLE_SIZE}>
        {wrapLinesSync(title, textWidth, picture === null ? 2 : 1, measure)}
      </Text>
      {detail !== "" && (
        <Text color={selected ? COLOR.onAccent : COLOR.inkSoft} fontSize={DETAIL_SIZE}>
          {wrapLinesSync(detail, textWidth, 1, (line) =>
            measure(line) * DETAIL_SIZE / TITLE_SIZE)}
        </Text>
      )}
    </>
  );
}

/** The pictures of the cards that show, asked for one after the other. */
function usePictures(shown: readonly DisplaySource[], load: LoadPicture | undefined) {
  const [pictures, setPictures] = React.useState<Record<string, SourcePicture | null>>({});
  const wanted = React.useRef(shown);
  wanted.current = shown;
  const key = shown.filter((source) => source.preview).map((source) => source.id).join("\n");
  React.useEffect(() => {
    if (!load || key === "") return;
    let cancelled = false;
    const sources = wanted.current.filter((source) => source.preview);
    const set = (id: string, picture: SourcePicture | null) => {
      if (!cancelled) {
        setPictures((now) =>
          now[id]?.path === picture?.path && id in now ? now : { ...now, [id]: picture }
        );
      }
    };
    void (async () => {
      await Promise.all(sources.map(async (source) => {
        const last = await load(source.preview!, true);
        if (last) set(source.id, last);
      }));
      for (const source of sources) {
        if (cancelled) return;
        set(source.id, await load(source.preview!, false));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [key, load]);
  return pictures;
}

export function DisplaySourcePicker(
  { sources, selectedId, width, height, position, loadPicture, onPick }: {
    sources: readonly DisplaySource[];
    selectedId: string | null;
    /** The panel it covers, in its own metres. */
    width: number;
    height: number;
    position: [number, number, number];
    loadPicture?: LoadPicture;
    onPick: (id: string) => void;
  },
) {
  const group = React.useRef<THREE.Group>(null);
  const [scale, setScale] = React.useState<number | null>(null);
  const [page, setPage] = React.useState(0);
  React.useLayoutEffect(() => {
    setScale(group.current?.getWorldScale(new THREE.Vector3()).x ?? 1);
  }, []);
  const screens = sources.filter((source) => source.kind === "screen");
  const windows = sources.filter((source) => source.kind === "window");
  const layout = pickerLayout(width, height, scale ?? 1, {
    screens: screens.length,
    windows: windows.length,
  });
  const { cols, rowHeight, screenRows, windowRows } = layout;
  const view = pickerPage(
    { screens, windows },
    { screens: cols * screenRows, windows: cols * windowRows },
    page,
  );
  const pictures = usePictures(
    scale == null ? [] : [...view.screens, ...view.windows],
    loadPicture,
  );
  const spanOf = (rows: number) => rows * rowHeight + Math.max(0, rows - 1) * PICKER_GAP;
  const screensHeight = spanOf(screenRows * 2);
  const windowsTop = screenRows > 0 ? screensHeight + HEADING + PICKER_GAP : 0;
  const card = (source: DisplaySource, index: number) => {
    const selected = source.id === selectedId;
    const picture = source.preview && loadPicture ? pictures[source.id] : null;
    const Content = source.kind === "window" ? WindowCardContent : ScreenCardContent;
    return (
      <Cell
        key={source.id}
        col={index % cols}
        row={Math.floor(index / cols)}
        surface={selected ? "accent" : "tile"}
        hoverGrow={false}
        alignItems="flex-start"
        justifyContent={picture === null ? "center" : "flex-end"}
        paddingX={CARD_PADDING}
        paddingY={CARD_PADDING_Y}
        gap={TEXT_GAP}
        onClick={() => onPick(source.id)}
      >
        <Content source={source} picture={picture} selected={selected} />
      </Cell>
    );
  };
  const nextPage = (rows: number) =>
    view.pages > 1 && (
      <Cell
        col={cols - 1}
        row={rows - 1}
        surface="tile"
        hoverGrow={false}
        flexDirection="row"
        gap={10}
        onClick={() => setPage(view.page + 1)}
      >
        <Icon name="arrow_forward" size={30} color={COLOR.ink} />
        <Text color={COLOR.inkSoft} fontSize={16}>{`Page ${view.page + 1} of ${view.pages}`}</Text>
      </Cell>
    );
  return (
    <group ref={group} position={position} userData={{ displaySourcePicker: true }}>
      {scale != null && (
        // Tracks of one pixel: the sections have rows of different heights.
        <Grid
          cols={1}
          rows={layout.height - PICKER_PADDING * 2}
          width={layout.width}
          height={layout.height}
          gap={0}
          padding={PICKER_PADDING}
          radius={RADIUS.shell}
          pixelSize={layout.pixelSize}
          pointerEventsOrder={20}
        >
          {screenRows > 0 && (
            <Cell col={0} row={0} rowSpan={screensHeight}>
              <Grid cols={cols} rows={screenRows} gap={PICKER_GAP} padding={0}>
                {view.screens.map(card)}
                {windowRows === 0 && nextPage(screenRows)}
              </Grid>
            </Cell>
          )}
          {screenRows > 0 && windowRows > 0 && (
            <Cell
              col={0}
              row={screensHeight + PICKER_GAP}
              rowSpan={HEADING - PICKER_GAP / 2}
              flexDirection="row"
              justifyContent="flex-start"
              paddingX={CARD_PADDING}
            >
              <Text color={COLOR.inkSoft} fontSize={18}>Windows</Text>
            </Cell>
          )}
          {windowRows > 0 && (
            <Cell col={0} row={windowsTop} rowSpan={spanOf(windowRows)}>
              <Grid cols={cols} rows={windowRows} gap={PICKER_GAP} padding={0} radius={20}>
                {view.windows.map(card)}
                {nextPage(windowRows)}
              </Grid>
            </Cell>
          )}
        </Grid>
      )}
    </group>
  );
}
