export type Point2D = {
  x: number;
  z: number;
};

export type FloorEffect = "peripheral" | "solid" | "proximity" | "pulse" | "dashed";
export type WallStyle = "grid" | "hex" | "bars" | "solid";
export type WallTriggerMode = "all" | "local";
export type AltitudeMode = "below" | "above";

export type BoundaryConfig = {
  enabled: boolean;
  /** Off by default: wireless headsets show a boundary of their own. */
  showOnWireless: boolean;
  points: Point2D[];
  /**
   * Column-major 4x4 rigid matrix (`playspaceFrame.petplayToRaw`) captured when `points` were
   * defined. Keeps the saved boundary locked to physical raw tracking space across space moves,
   * `webxr` reloads, and PetPlay restarts.
   */
  anchorToRaw: number[] | null;
  floorY: number;

  // Floor boundary
  floorEnabled: boolean;
  floorAlwaysShow: boolean;
  floorEffect: FloorEffect;
  floorWidth: number;
  floorOpacity: number;
  floorColor: string;
  floorProximityDistance: number;

  // Peripheral gaze filter (used when floorEffect === "peripheral")
  gazeFilterAngleDeg: number;
  gazeFilterSoftnessDeg: number;
  gazeFilterCenterOpacity: number;
  gazeOverrideDistance: number;
  gazeOverrideBlend: number;

  // Altitude hiding
  altitudeHideEnabled: boolean;
  altitudeMode: AltitudeMode;
  altitudeThreshold: number;
  altitudeFadeBand: number;

  // Walls
  wallEnabled: boolean;
  wallAlwaysShow: boolean;
  wallStyle: WallStyle;
  wallTriggerMode: WallTriggerMode;
  wallHeight: number;
  wallFadeDistance: number;
  wallFullDistance: number;
  wallOpacity: number;
  wallColor: string;
  wallTrackHands: boolean;

  // Reorient (look-down reveal, look-up ceiling, & directional room origin)
  reorientEnabled: boolean;
  reorientLookDownAngleDeg: number;
  reorientFadeBandDeg: number;
  reorientOverrideFloorEffect: boolean;
  reorientShowWalls: boolean;
  reorientShowOrigin: boolean;
  reorientLookUpEnabled: boolean;
  reorientLookUpAngleDeg: number;
  reorientLookUpHeight: number;
  reorientLookUpShowOrigin: boolean;
  originAlwaysShow: boolean;
  originUsePlayspaceCenter: boolean;
  originX: number;
  originZ: number;
  originForwardYawDeg: number;
  originScale: number;

  // Center marker (legacy alias kept for backwards compatibility)
  centerMarkerEnabled: boolean;
};

export type SavedProfile = {
  id: string;
  name: string;
  savedAt: number;
  config: BoundaryConfig;
};

export type BoundaryState = {
  config: BoundaryConfig;
  profiles: SavedProfile[];
  panelOpen: boolean;
  editMode: boolean;
};

export const COLOR_SWATCHES = [
  { label: "Cyan", hex: "#38e8ff" },
  { label: "Mint", hex: "#42f5a7" },
  { label: "Blue", hex: "#5b8cff" },
  { label: "Violet", hex: "#b274ff" },
  { label: "Rose", hex: "#ff5c8a" },
  { label: "Amber", hex: "#ffb84d" },
  { label: "White", hex: "#f0f6ff" },
] as const;

export const DEFAULT_CONFIG: BoundaryConfig = {
  enabled: true,
  showOnWireless: false,
  points: [
    { x: -1.2, z: -1.2 },
    { x: 1.2, z: -1.2 },
    { x: 1.2, z: 1.2 },
    { x: -1.2, z: 1.2 },
  ],
  anchorToRaw: null,
  floorY: 0.006,

  floorEnabled: true,
  floorAlwaysShow: true,
  floorEffect: "peripheral",
  floorWidth: 0.036,
  floorOpacity: 0.88,
  floorColor: "#38e8ff",
  floorProximityDistance: 0.9,

  gazeFilterAngleDeg: 32,
  gazeFilterSoftnessDeg: 4,
  gazeFilterCenterOpacity: 0.0,
  gazeOverrideDistance: 0.55,
  gazeOverrideBlend: 0.1,

  altitudeHideEnabled: false,
  altitudeMode: "below",
  altitudeThreshold: 1.1,
  altitudeFadeBand: 0.2,

  wallEnabled: true,
  wallAlwaysShow: false,
  wallStyle: "grid",
  wallTriggerMode: "all",
  wallHeight: 2.2,
  wallFadeDistance: 0.75,
  wallFullDistance: 0.2,
  wallOpacity: 0.65,
  wallColor: "#ff5c8a",
  wallTrackHands: true,

  reorientEnabled: true,
  reorientLookDownAngleDeg: 52,
  reorientFadeBandDeg: 12,
  reorientOverrideFloorEffect: true,
  reorientShowWalls: false,
  reorientShowOrigin: true,
  reorientLookUpEnabled: true,
  reorientLookUpAngleDeg: 52,
  reorientLookUpHeight: 2.4,
  reorientLookUpShowOrigin: true,
  originAlwaysShow: false,
  originUsePlayspaceCenter: true,
  originX: 0,
  originZ: 0,
  originForwardYawDeg: 0,
  originScale: 1.0,

  centerMarkerEnabled: false,
};

export function sanitizeConfig(raw: unknown): BoundaryConfig {
  if (!raw || typeof raw !== "object") return cloneConfig(DEFAULT_CONFIG);
  const r = raw as Record<string, unknown>;
  const num = (key: keyof BoundaryConfig, min: number, max: number): number => {
    const val = Number(r[key]);
    const fallback = DEFAULT_CONFIG[key] as number;
    if (!Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, val));
  };
  const bool = (key: keyof BoundaryConfig): boolean =>
    typeof r[key] === "boolean" ? (r[key] as boolean) : (DEFAULT_CONFIG[key] as boolean);
  const str = (key: keyof BoundaryConfig): string =>
    typeof r[key] === "string" && r[key].length > 0
      ? (r[key] as string)
      : (DEFAULT_CONFIG[key] as string);

  let points = DEFAULT_CONFIG.points.map((p) => ({ ...p }));
  if (Array.isArray(r.points) && r.points.length >= 3) {
    const parsed: Point2D[] = [];
    for (const pt of r.points) {
      if (
        pt &&
        typeof pt === "object" &&
        Number.isFinite(Number((pt as Record<string, unknown>).x)) &&
        Number.isFinite(Number((pt as Record<string, unknown>).z))
      ) {
        parsed.push({
          x: Number((pt as Record<string, unknown>).x),
          z: Number((pt as Record<string, unknown>).z),
        });
      }
    }
    if (parsed.length >= 3) points = parsed;
  }

  const floorEffect =
    r.floorEffect === "peripheral" ||
      r.floorEffect === "solid" ||
      r.floorEffect === "proximity" ||
      r.floorEffect === "pulse" ||
      r.floorEffect === "dashed"
      ? r.floorEffect
      : DEFAULT_CONFIG.floorEffect;

  const wallStyle =
    r.wallStyle === "grid" ||
      r.wallStyle === "hex" ||
      r.wallStyle === "bars" ||
      r.wallStyle === "solid"
      ? r.wallStyle
      : DEFAULT_CONFIG.wallStyle;

  const wallTriggerMode: WallTriggerMode =
    r.wallTriggerMode === "all" || r.wallTriggerMode === "local"
      ? r.wallTriggerMode
      : DEFAULT_CONFIG.wallTriggerMode;

  const altitudeMode = r.altitudeMode === "below" || r.altitudeMode === "above"
    ? r.altitudeMode
    : DEFAULT_CONFIG.altitudeMode;

  const wallFadeDistance = num("wallFadeDistance", 0.15, 2.5);
  const wallFullDistance = Math.min(wallFadeDistance - 0.05, num("wallFullDistance", 0.0, 1.5));

  let anchorToRaw: number[] | null = null;
  if (
    Array.isArray(r.anchorToRaw) &&
    r.anchorToRaw.length === 16 &&
    r.anchorToRaw.every((v) => Number.isFinite(Number(v)))
  ) {
    anchorToRaw = r.anchorToRaw.map((v) => Number(v));
  }

  return {
    enabled: bool("enabled"),
    showOnWireless: bool("showOnWireless"),
    points,
    anchorToRaw,
    floorY: num("floorY", -0.2, 0.2),

    floorEnabled: bool("floorEnabled"),
    floorAlwaysShow: bool("floorAlwaysShow"),
    floorEffect,
    floorWidth: num("floorWidth", 0.008, 0.15),
    floorOpacity: num("floorOpacity", 0.05, 1.0),
    floorColor: str("floorColor"),
    floorProximityDistance: num("floorProximityDistance", 0.2, 3.0),

    gazeFilterAngleDeg: num("gazeFilterAngleDeg", 5, 85),
    gazeFilterSoftnessDeg: num("gazeFilterSoftnessDeg", 1, 25),
    gazeFilterCenterOpacity: num("gazeFilterCenterOpacity", 0.0, 0.5),
    gazeOverrideDistance: num("gazeOverrideDistance", 0.1, 2.5),
    gazeOverrideBlend: num("gazeOverrideBlend", 0.03, 0.6),

    altitudeHideEnabled: bool("altitudeHideEnabled"),
    altitudeMode,
    altitudeThreshold: num("altitudeThreshold", 0.2, 2.6),
    altitudeFadeBand: num("altitudeFadeBand", 0.02, 0.8),

    wallEnabled: bool("wallEnabled"),
    wallAlwaysShow: bool("wallAlwaysShow"),
    wallStyle,
    wallTriggerMode,
    wallHeight: num("wallHeight", 0.4, 3.5),
    wallFadeDistance,
    wallFullDistance: Math.max(0, wallFullDistance),
    wallOpacity: num("wallOpacity", 0.05, 1.0),
    wallColor: str("wallColor"),
    wallTrackHands: bool("wallTrackHands"),

    reorientEnabled: bool("reorientEnabled"),
    reorientLookDownAngleDeg: num("reorientLookDownAngleDeg", 25, 82),
    reorientFadeBandDeg: num("reorientFadeBandDeg", 2, 30),
    reorientOverrideFloorEffect: bool("reorientOverrideFloorEffect"),
    reorientShowWalls: bool("reorientShowWalls"),
    reorientShowOrigin: bool("reorientShowOrigin"),
    reorientLookUpEnabled: bool("reorientLookUpEnabled"),
    reorientLookUpAngleDeg: num("reorientLookUpAngleDeg", 25, 82),
    reorientLookUpHeight: num("reorientLookUpHeight", 1.4, 3.8),
    reorientLookUpShowOrigin: bool("reorientLookUpShowOrigin"),
    originAlwaysShow: bool("originAlwaysShow"),
    originUsePlayspaceCenter: bool("originUsePlayspaceCenter"),
    originX: num("originX", -8, 8),
    originZ: num("originZ", -8, 8),
    originForwardYawDeg: ((num("originForwardYawDeg", -360, 360) % 360) + 360) % 360,
    originScale: num("originScale", 0.5, 2.0),

    centerMarkerEnabled: bool("centerMarkerEnabled"),
  };
}

/** Whether the boundary is on for the headset in use. */
export function boundaryIsOn(
  config: Pick<BoundaryConfig, "enabled" | "showOnWireless">,
  wireless: boolean,
): boolean {
  return config.enabled && (!wireless || config.showOnWireless);
}

/** The change that switches it for the headset in use, leaving wired use alone on a wireless one. */
export function boundaryOnPatch(on: boolean, wireless: boolean): Partial<BoundaryConfig> {
  if (!wireless) return { enabled: on };
  return on ? { enabled: true, showOnWireless: true } : { showOnWireless: false };
}

export function cloneConfig(cfg: BoundaryConfig): BoundaryConfig {
  return {
    ...cfg,
    points: cfg.points.map((p) => ({ x: p.x, z: p.z })),
    anchorToRaw: cfg.anchorToRaw ? [...cfg.anchorToRaw] : null,
  };
}
