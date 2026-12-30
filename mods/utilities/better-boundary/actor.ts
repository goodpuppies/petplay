import { actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import {
  type BoundaryConfig,
  type BoundaryState,
  cloneConfig,
  DEFAULT_CONFIG,
  sanitizeConfig,
  type SavedProfile,
} from "./types.ts";

function getConfigPath(): string {
  const xdg = Deno.env.get("XDG_CONFIG_HOME");
  if (xdg) return `${xdg}/petplay/better-boundary.json`;
  const appData = Deno.env.get("APPDATA");
  if (appData) return `${appData}/PetPlay/better-boundary.json`;
  const home = Deno.env.get("HOME") ?? ".";
  return `${home}/.config/petplay/better-boundary.json`;
}

type PersistedFile = {
  config: BoundaryConfig;
  profiles: SavedProfile[];
};

function sanitizeProfiles(raw: unknown): SavedProfile[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedProfile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.name !== "string" || !r.id || !r.name) continue;
    out.push({
      id: r.id,
      name: r.name,
      savedAt: Number.isFinite(Number(r.savedAt)) ? Number(r.savedAt) : Date.now(),
      config: sanitizeConfig(r.config),
    });
  }
  return out;
}

function loadSavedData(): PersistedFile {
  try {
    const raw = JSON.parse(Deno.readTextFileSync(getConfigPath()));
    if (raw && typeof raw === "object" && "config" in raw) {
      return {
        config: sanitizeConfig((raw as Record<string, unknown>).config),
        profiles: sanitizeProfiles((raw as Record<string, unknown>).profiles),
      };
    }
    // Backwards-compatible load of flat BoundaryConfig file.
    return {
      config: sanitizeConfig(raw),
      profiles: [],
    };
  } catch {
    return {
      config: cloneConfig(DEFAULT_CONFIG),
      profiles: [],
    };
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSave(config: BoundaryConfig, profiles: SavedProfile[]): void {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const path = getConfigPath();
      const dir = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
      if (dir) Deno.mkdirSync(dir, { recursive: true });
      const data: PersistedFile = { config, profiles };
      Deno.writeTextFileSync(path, JSON.stringify(data, null, 2));
    } catch {
      // ignore persistence errors
    }
  }, 180);
}

const initial = loadSavedData();

const state = actorState({
  name: "better_boundary",
  config: initial.config,
  profiles: initial.profiles,
  panelOpen: false,
  editMode: false,
  revision: 1,
});

function snapshot(): BoundaryState & { revision: number } {
  return {
    config: state.config,
    profiles: state.profiles,
    panelOpen: state.panelOpen,
    editMode: state.editMode,
    revision: state.revision,
  };
}

async function syncWristActive(active: boolean): Promise<void> {
  try {
    const webxr = await PostMan.find("webxr");
    if (webxr) {
      await PostMan.PostMessage({
        target: webxr,
        type: "MODSETWRISTBUTTONACTIVE",
        payload: { id: "better-boundary", active },
      });
    }
  } catch {
    // webxr may not be ready
  }
}

new PostMan(
  state,
  {
    __INIT__: () => {},
    GETSTATE: () => snapshot(),
    UPDATECONFIG: (patch: Partial<BoundaryConfig>) => {
      state.config = sanitizeConfig({ ...state.config, ...(patch ?? {}) });
      state.revision++;
      scheduleSave(state.config, state.profiles);
      return snapshot();
    },
    SAVEPROFILE: (payload?: { id?: string; name?: string }) => {
      const existingIdx = payload?.id
        ? state.profiles.findIndex((p) => p.id === payload.id)
        : payload?.name
        ? state.profiles.findIndex((p) => p.name.toLowerCase() === payload.name!.toLowerCase())
        : -1;
      const now = Date.now();
      if (existingIdx >= 0) {
        const prev = state.profiles[existingIdx]!;
        const updated: SavedProfile = {
          id: prev.id,
          name: payload?.name?.trim() || prev.name,
          savedAt: now,
          config: cloneConfig(state.config),
        };
        state.profiles = state.profiles.map((p, i) => (i === existingIdx ? updated : p));
      } else {
        const name = payload?.name?.trim() || `Profile ${state.profiles.length + 1}`;
        const id = `prof_${now}_${Math.random().toString(36).slice(2, 6)}`;
        state.profiles = [
          ...state.profiles,
          { id, name, savedAt: now, config: cloneConfig(state.config) },
        ];
      }
      state.revision++;
      scheduleSave(state.config, state.profiles);
      return snapshot();
    },
    LOADPROFILE: (payload: { id: string }) => {
      const found = state.profiles.find((p) => p.id === payload?.id);
      if (found) {
        // Which headsets show it is not part of a playspace profile.
        const { showOnWireless } = state.config;
        state.config = sanitizeConfig({ ...cloneConfig(found.config), showOnWireless });
        state.revision++;
        scheduleSave(state.config, state.profiles);
      }
      return snapshot();
    },
    DELETEPROFILE: (payload: { id: string }) => {
      state.profiles = state.profiles.filter((p) => p.id !== payload?.id);
      state.revision++;
      scheduleSave(state.config, state.profiles);
      return snapshot();
    },
    TOGGLEPANEL: () => {
      state.panelOpen = !state.panelOpen;
      state.revision++;
      void syncWristActive(state.panelOpen);
      return snapshot();
    },
    SETPANELOPEN: (open: boolean) => {
      state.panelOpen = Boolean(open);
      state.revision++;
      void syncWristActive(state.panelOpen);
      return snapshot();
    },
    SETEDITMODE: (edit: boolean) => {
      state.editMode = Boolean(edit);
      state.revision++;
      return snapshot();
    },
    RESETDEFAULTS: () => {
      state.config = cloneConfig(DEFAULT_CONFIG);
      state.editMode = false;
      state.revision++;
      scheduleSave(state.config, state.profiles);
      return snapshot();
    },
  } as const,
);
