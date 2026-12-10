/**
 * Mounts every enabled mod's entry for one surface (`catalog.ts`). Place it once inside the UI
 * root it belongs to; it renders nothing of its own. Disabling a mod (`disabledMods`) unmounts
 * its entry, which removes whatever it contributed.
 */
import React, { useEffect, useState } from "react";
import { useSetting } from "../settings.ts";
import { getPetplayLogger } from "../logging.ts";
import { listMods, type ModInfo, type ModSurfaceId } from "./catalog.ts";

const log = getPetplayLogger(["mods"]);

export function ModSurface({ surface }: { surface: ModSurfaceId }) {
  const disabled = useSetting("disabledMods");
  const mods = listMods().filter((mod) =>
    mod.error == null && mod.entries[surface] != null && !disabled.includes(mod.id)
  );
  return (
    <>
      {mods.map((mod) => (
        <ModEntry
          key={`${mod.source}:${mod.id}`}
          mod={mod}
          url={mod.entries[surface]!}
          surface={surface}
        />
      ))}
    </>
  );
}

function ModEntry({ mod, url, surface }: { mod: ModInfo; url: string; surface: ModSurfaceId }) {
  const [Entry, setEntry] = useState<React.ComponentType | null>(null);
  useEffect(() => {
    let live = true;
    import(url).then(
      (module: { default?: unknown }) => {
        if (!live) return;
        if (typeof module.default !== "function") {
          log.error("mod {id}: {surface} entry {url} has no default-exported component", {
            id: mod.id,
            surface,
            url,
          });
          return;
        }
        setEntry(() => module.default as React.ComponentType);
      },
      (error: unknown) => {
        log.error("mod {id}: {surface} entry {url} failed to load: {error}", {
          id: mod.id,
          surface,
          url,
          error: String(error),
        });
      },
    );
    return () => {
      live = false;
    };
  }, [url]);
  if (Entry == null) return null;
  return (
    <ModErrorBoundary id={mod.id} surface={surface}>
      <Entry />
    </ModErrorBoundary>
  );
}

class ModErrorBoundary extends React.Component<
  { id: string; surface: ModSurfaceId; children: React.ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    log.error("mod {id}: {surface} entry threw and was unmounted: {error}", {
      id: this.props.id,
      surface: this.props.surface,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }

  override render() {
    return this.state.failed ? null : this.props.children;
  }
}
