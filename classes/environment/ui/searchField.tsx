/** A search field: text typed with the VR keyboard into PetPlay's own UI. */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { applyTextKey } from "../keyboard/textKeys.ts";
import { Cell, Grid, useCellRect } from "./grid.tsx";
import { Icon } from "./icons.tsx";
import { CellText } from "./settingsControls.tsx";
import { beginTextInput } from "./textInput.ts";
import { COLOR } from "./tokens.ts";

/** Text typed with the VR keyboard; null while not searching. */
export function useSearch(onSubmit: () => void) {
  const [query, setQuery] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const stop = useRef<(() => void) | null>(null);
  const text = useRef("");
  const submit = useRef(onSubmit);
  submit.current = onSubmit;
  const close = useCallback(() => {
    stop.current?.();
    stop.current = null;
    text.current = "";
    setTyping(false);
    setQuery(null);
  }, []);
  const open = useCallback(() => {
    if (stop.current) return;
    setQuery(text.current);
    setTyping(true);
    stop.current = beginTextInput({
      onKey: (event) => {
        const result = applyTextKey(text.current, event);
        if ("text" in result) {
          text.current = result.text;
          setQuery(result.text);
        } else if (result.action === "submit") submit.current();
        else close();
      },
      onLost: () => {
        stop.current = null;
        setTyping(false);
      },
    });
  }, [close]);
  useEffect(() => close, [close]);
  return { query, typing, open, close };
}

const TEXT_SIZE = 18;
const TEXT_INSET = 30;
/** About as wide as a character gets on average, to show the end of a long text. */
const CHAR_WIDTH = 8.4;

function FieldText({ search, placeholder, dim }: {
  search: ReturnType<typeof useSearch>;
  placeholder: string;
  /** The placeholder's colour. */
  dim: string;
}) {
  const { query, typing } = search;
  const width = (useCellRect()?.width ?? 0) - TEXT_INSET * 2;
  const chars = Math.max(1, Math.floor(width / CHAR_WIDTH));
  return (
    <CellText
      fontSize={TEXT_SIZE}
      color={query != null ? COLOR.ink : dim}
      inset={TEXT_INSET}
    >
      {query != null ? `${query.slice(-chars)}${typing ? "_" : ""}` : placeholder}
    </CellText>
  );
}

/** Fills its cell. Its last column of `cols` is the button that clears it, while searching. */
export function SearchField({ search, placeholder = "Search", cols = 5, surface = "well" }: {
  search: ReturnType<typeof useSearch>;
  placeholder?: string;
  cols?: number;
  /** `tile` on the window's own ground, where a well does not show. */
  surface?: "well" | "tile";
}) {
  const searching = search.query != null;
  const dim = surface === "tile" ? COLOR.inkSoft : COLOR.inkDim;
  return (
    <Grid cols={cols} rows={1} padding={0} gap={0}>
      <Cell
        col={0}
        row={0}
        colSpan={searching ? cols - 1 : cols}
        surface={surface}
        hoverGrow={false}
        flexDirection="row"
        alignItems="center"
        justifyContent="flex-start"
        paddingX={14}
        gap={12}
        onClick={search.open}
      >
        <Icon name="search" size={22} color={search.typing ? COLOR.accent : dim} />
        <FieldText search={search} placeholder={placeholder} dim={dim} />
      </Cell>
      {searching && (
        <Cell col={cols - 1} row={0} onClick={search.close}>
          <Icon name="close" size={22} color={COLOR.ink} />
        </Cell>
      )}
    </Grid>
  );
}
