/**
 * The MSDF `Text` component for PetPlay's overlay UI.
 *
 * Wraps `@pmndrs/uikit`'s `Content` around `MsdfText` with two guarantees that the
 * bare bridge `Text` lacked:
 *
 * 1. **Lockstep font-load and bounding-box sync.** Font loading is tracked once in
 *    this component (`peekMsdfFontAssets` / `getMsdfFontAssets`), so `Content`'s
 *    measured `width`/`height` and `MsdfText`'s glyph mesh always commit in the same
 *    render. Passing `keepAspectRatio={false}` prevents Yoga's `defaultAspectRatio`
 *    from fighting explicit `width`/`height` during dynamic text updates (clock,
 *    tooltips, readouts), and re-notifying `Content` whenever the mesh attaches or
 *    the string changes keeps `Content`'s scale locked to 1:1 with the glyphs.
 * 2. **Non-blocking pointer events by default.** Labels and icons sit inside buttons;
 *    defaulting `pointerEvents="none"` prevents moving a laser from a button onto its
 *    child icon/label from firing a second `onPointerOver` and duplicate haptic.
 */
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type ContainerProperties as UIKitContainerProperties,
  Content,
} from "../../../submodules/threewebxrwebgpudeno/uikit-r3f.tsx";
import {
  DEFAULT_MSDF_FONT,
  getMsdfFontAssets,
  measureMsdfTextNow,
  type MsdfFontId,
  MsdfText,
  type MsdfTextMetrics,
  peekMsdfFontAssets,
} from "../../../submodules/threewebxrwebgpudeno/msdf-text.tsx";

const MSDF_METRICS_CACHE_MAX = 512;
const msdfMetricsCache = new Map<string, MsdfTextMetrics>();

function measureMsdfTextCached(
  key: string,
  text: string,
  fontSize: number,
  textAlign: "left" | "center" | "right",
  font: MsdfFontId,
): MsdfTextMetrics | undefined {
  const cached = msdfMetricsCache.get(key);
  if (cached !== undefined) return cached;
  const measured = measureMsdfTextNow(text, fontSize, undefined, textAlign, font);
  if (measured !== undefined) {
    if (msdfMetricsCache.size >= MSDF_METRICS_CACHE_MAX) {
      const oldest = msdfMetricsCache.keys().next().value;
      if (oldest !== undefined) msdfMetricsCache.delete(oldest);
    }
    msdfMetricsCache.set(key, measured);
  }
  return measured;
}

export type TextProps =
  & Omit<UIKitContainerProperties, "children" | "width" | "height" | "color" | "opacity">
  & {
    children: React.ReactNode;
    color?: string | number;
    opacity?: number;
    fontSize?: number;
    fontWeight?: string | number;
    pixelSize?: number;
    textAlign?: "left" | "center" | "right";
    /** Which MSDF atlas to draw from. Icons are just a different font. */
    font?: MsdfFontId;
  };

/**
 * The default MSDF font (roboto) holds printable ASCII only. These stand in for the characters
 * PetPlay's strings use most; anything else outside the font is drawn as nothing.
 */
const ASCII_STAND_INS: Record<string, string> = {
  "…": "...",
  "·": "-",
  "—": "-",
  "–": "-",
  "×": "x",
  "°": " deg",
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  "→": "->",
  "←": "<-",
};
const NON_ASCII = /[^\x20-\x7e\n]/g;

/** `text` as `font` can draw it: for the default font, ASCII stand-ins for what it lacks. */
export function drawableText(text: string, font: MsdfFontId = DEFAULT_MSDF_FONT): string {
  if (font !== DEFAULT_MSDF_FONT) return text;
  return text.replace(NON_ASCII, (char) => ASCII_STAND_INS[char] ?? char);
}

function flattenTextChildren(children: React.ReactNode): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(flattenTextChildren).join("");
  return String(children);
}

// deno-lint-ignore no-explicit-any
export const Text = forwardRef<any, TextProps>(function Text({
  children,
  color = "#ffffff",
  opacity = 1,
  fontSize = 16,
  fontWeight: _fontWeight,
  pixelSize = 0.001,
  textAlign = "left",
  font = DEFAULT_MSDF_FONT,
  pointerEvents,
  ...props
}: TextProps, forwardedRef) {
  const text = drawableText(flattenTextChildren(children), font);
  const [loadedFont, setLoadedFont] = useState<MsdfFontId | null>(
    () => (peekMsdfFontAssets(font) ? font : null),
  );

  useEffect(() => {
    if (loadedFont === font) return;
    if (peekMsdfFontAssets(font)) {
      setLoadedFont(font);
      return;
    }
    let cancelled = false;
    getMsdfFontAssets(font).then(() => {
      if (!cancelled) setLoadedFont(font);
    });
    return () => {
      cancelled = true;
    };
  }, [font, loadedFont]);

  const fontReady = loadedFont === font || peekMsdfFontAssets(font) != null;
  const key = `${font}\u0000${fontSize}\u0000${textAlign}\u0000${text}`;

  const measured = useMemo(
    () => (fontReady ? measureMsdfTextCached(key, text, fontSize, textAlign, font) : undefined),
    [font, fontReady, fontSize, key, text, textAlign],
  );

  const metrics = measured ?? {
    width: Math.max(1, text.length * fontSize * 0.6),
    height: fontSize,
    bounds: { minX: 0, maxX: fontSize, minY: -fontSize, maxY: 0 },
    scale: fontSize / 84,
  };

  const contentRef = useRef<{ notifyAncestorsChanged?: () => void } | null>(null);
  const notifyContent = useCallback(() => {
    contentRef.current?.notifyAncestorsChanged?.();
  }, []);

  useLayoutEffect(() => {
    if (fontReady) notifyContent();
  }, [fontReady, key, metrics, notifyContent]);

  // deno-lint-ignore no-explicit-any
  const handleMeshRef = useCallback((mesh: any) => {
    if (typeof forwardedRef === "function") forwardedRef(mesh);
    else if (forwardedRef != null) forwardedRef.current = mesh;
    if (mesh != null) notifyContent();
  }, [forwardedRef, notifyContent]);

  const width = Math.max(1, metrics.width);
  const height = Math.max(1, metrics.height);
  const worldScale = metrics.scale * pixelSize;
  const worldWidth = width * pixelSize;
  const worldHeight = height * pixelSize;
  const textPosition: [number, number, number] = [
    -worldWidth * 0.5 - metrics.bounds.minX * worldScale,
    worldHeight * 0.5 - metrics.bounds.maxY * worldScale,
    0.001,
  ];

  // Default to pointerEvents="none" unless the caller explicitly attaches pointer handlers.
  const hasPointerHandler = "onClick" in props || "onPointerDown" in props ||
    "onPointerUp" in props || "onPointerOver" in props || "onPointerOut" in props;
  const effectivePointerEvents = pointerEvents ?? (hasPointerHandler ? undefined : "none");

  return (
    <Content
      ref={contentRef}
      width={width}
      height={height}
      flexShrink={0}
      keepAspectRatio={false}
      pointerEvents={effectivePointerEvents}
      {...props}
    >
      {fontReady
        ? (
          <MsdfText
            ref={handleMeshRef}
            text={text}
            font={font}
            color={color}
            opacity={opacity}
            fontSize={worldScale}
            align={textAlign}
            position={textPosition}
          />
        )
        : null}
    </Content>
  );
});
