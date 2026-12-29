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

/** Cards in the order they are shown: this machine's screens, what others share, its windows. */
export function displaySources(outputs: readonly SourceOutput[]): DisplaySource[] {
  const screens: DisplaySource[] = [];
  const shared: DisplaySource[] = [];
  const windows: DisplaySource[] = [];
  for (const output of outputs) {
    const { id } = output;
    const title = output.title || output.name;
    if (output.local) {
      const details = [output.app, output.minimized ? "Minimized" : ""].filter(Boolean);
      windows.push({
        id,
        title,
        detail: details.join(", "),
        ...(output.minimized ? {} : { preview: { id } }),
      });
    } else if (output.household || output.overlayHostActor) {
      const from = output.household?.machine;
      shared.push({ id, title, detail: from ? `Shared by ${from}` : "Shared" });
    } else {
      screens.push({
        id,
        title,
        ...(output.notCaptured
          ? { detail: "Not captured" }
          : { preview: { id, output: output.name } }),
      });
    }
  }
  return [...screens, ...shared, ...windows];
}

const PICKER_GAP = 12;
const PICKER_PADDING = 16;
/** Smallest picker that still reads: two cards by two. A smaller display's cards shrink with it. */
const MIN_WIDTH = 430;
const MIN_HEIGHT = 300;
const CARD_WIDTH = 215;
const CARD_HEIGHT = 150;

/**
 * The picker's size in pixels and its cards, for a panel of `width` x `height` metres drawn
 * `scale` times that. Cards keep their size on a display scaled down, so fewer fit on a page.
 */
export function pickerLayout(width: number, height: number, scale: number) {
  const shown = Math.min(
    1,
    Math.max(scale, MIN_WIDTH / (width * 1000), MIN_HEIGHT / (height * 1000)),
  );
  const px = { width: Math.round(width * 1000 * shown), height: Math.round(height * 1000 * shown) };
  const fit = (size: number, card: number, max: number) =>
    Math.min(max, Math.max(2, Math.floor(size / card)));
  return {
    ...px,
    pixelSize: 0.001 / shown,
    cols: fit(px.width, CARD_WIDTH, 4),
    rows: fit(px.height, CARD_HEIGHT, 5),
  };
}

const NOTHING: readonly DisplaySource[] = [];

/** The sources on `page`; the last place goes to the "next page" button when there are more. */
export function pickerPage<T>(sources: readonly T[], places: number, page: number) {
  if (sources.length <= places) return { shown: [...sources], page: 0, pages: 1 };
  const size = places - 1;
  const pages = Math.ceil(sources.length / size);
  const at = page % pages;
  return { shown: sources.slice(at * size, (at + 1) * size), page: at, pages };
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

/** `picture`: undefined while it is on its way, null when there is none. */
function CardContent({ source, picture, selected }: {
  source: DisplaySource;
  picture: SourcePicture | null | undefined;
  selected: boolean;
}) {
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
  const layout = pickerLayout(width, height, scale ?? 1);
  const { cols, rows, pixelSize } = layout;
  const view = pickerPage(sources, cols * rows, page);
  const pictures = usePictures(scale == null ? NOTHING : view.shown, loadPicture);
  return (
    <group ref={group} position={position} userData={{ displaySourcePicker: true }}>
      {scale != null && (
        <Grid
          cols={cols}
          rows={rows}
          width={layout.width}
          height={layout.height}
          gap={PICKER_GAP}
          padding={PICKER_PADDING}
          radius={RADIUS.shell}
          pixelSize={pixelSize}
          pointerEventsOrder={20}
        >
          {view.shown.map((source, index) => {
            const selected = source.id === selectedId;
            const picture = source.preview && loadPicture ? pictures[source.id] : null;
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
                <CardContent source={source} picture={picture} selected={selected} />
              </Cell>
            );
          })}
          {view.pages > 1 && (
            <Cell
              col={cols - 1}
              row={rows - 1}
              surface="tile"
              hoverGrow={false}
              gap={6}
              onClick={() => setPage(view.page + 1)}
            >
              <Icon name="arrow_forward" size={40} color={COLOR.ink} />
              <Text color={COLOR.inkSoft} fontSize={16}>
                {`Page ${view.page + 1} of ${view.pages}`}
              </Text>
            </Cell>
          )}
        </Grid>
      )}
    </group>
  );
}
