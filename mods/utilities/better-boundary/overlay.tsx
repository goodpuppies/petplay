import React, { useCallback, useEffect, useRef, useState } from "react";
import { playspaceFrame } from "@petplay/classes/playspaceFrame.ts";
import { readSteamVrCollisionBounds } from "@petplay/classes/playspaceMover.ts";
import * as toastStore from "@petplay/classes/environment/toastStore.ts";
import { getAgentReplBaseUrl } from "@petplay/classes/utils.ts";
import { BoundaryMesh, type LiveTelemetry } from "./boundaryMesh.tsx";
import { EditHandles } from "./editHandles.tsx";
import {
  extractPolygonFromSteamVrQuads,
  makeRectPolygon,
  polygonCentroid,
  rotatePolygon,
  scalePolygon,
} from "./geometry.ts";
import { BoundaryMenuPanel } from "./menuPanel.tsx";
import {
  type BoundaryConfig,
  type BoundaryState,
  DEFAULT_CONFIG,
  type Point2D,
  type SavedProfile,
} from "./types.ts";

type ActorSnapshot = BoundaryState & { revision: number };

async function sendActor<T = ActorSnapshot>(
  type: string,
  payload: unknown = null,
  signal?: AbortSignal,
): Promise<T | null> {
  try {
    const res = await fetch(`${getAgentReplBaseUrl()}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "better_boundary", type, payload, reply: true }),
      signal,
    });
    const body = await res.json();
    return body?.ok ? (body.result as T) : null;
  } catch {
    return null;
  }
}

export function BetterBoundaryOverlay() {
  const [config, setConfig] = useState<BoundaryConfig>(DEFAULT_CONFIG);
  const [profiles, setProfiles] = useState<SavedProfile[]>([]);
  const [panelOpen, setPanelOpen] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [selectedCorner, setSelectedCorner] = useState<number | null>(null);
  const [undoStack, setUndoStack] = useState<Point2D[][]>([]);
  const [statusText, setStatusText] = useState("");

  const telemetryRef = useRef<LiveTelemetry>({
    headX: 0,
    headY: 1.5,
    headZ: 0,
    lookDownDeg: 0,
    headYawDeg: 0,
    trackedDeviceCount: 1,
  });
  const lastRevisionRef = useRef(0);
  const draggingRef = useRef(false);
  const pointsRef = useRef<Point2D[]>(DEFAULT_CONFIG.points);
  pointsRef.current = config.points;

  const applySnapshot = useCallback((snap: ActorSnapshot | null) => {
    if (!snap) return;
    if (draggingRef.current) return;
    if (snap.revision === lastRevisionRef.current) return;
    lastRevisionRef.current = snap.revision;
    setConfig(snap.config);
    setProfiles(snap.profiles ?? []);
    setPanelOpen(snap.panelOpen);
    setEditMode(snap.editMode);
  }, []);

  // Poll actor state so wrist button & Settings page changes sync seamlessly.
  useEffect(() => {
    const ac = new AbortController();
    const poll = async () => {
      const snap = await sendActor<ActorSnapshot>("GETSTATE", null, ac.signal);
      if (!ac.signal.aborted) applySnapshot(snap);
    };
    void poll();
    const id = setInterval(() => void poll(), 350);
    return () => {
      ac.abort();
      clearInterval(id);
    };
  }, [applySnapshot]);

  const flashStatus = useCallback((msg: string) => {
    setStatusText(msg);
    setTimeout(() => {
      setStatusText((cur) => (cur === msg ? "" : cur));
    }, 3500);
  }, []);

  const updateConfig = useCallback((patch: Partial<BoundaryConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
    void sendActor<ActorSnapshot>("UPDATECONFIG", patch).then((snap) => {
      if (snap) {
        lastRevisionRef.current = snap.revision;
        setConfig(snap.config);
      }
    });
  }, []);

  const pushUndo = useCallback((pts: readonly Point2D[]) => {
    setUndoStack((prev) => [...prev.slice(-14), pts.map((p) => ({ ...p }))]);
  }, []);

  const handleClose = useCallback(() => {
    setPanelOpen(false);
    void sendActor<ActorSnapshot>("SETPANELOPEN", false).then((snap) => {
      if (snap) lastRevisionRef.current = snap.revision;
    });
  }, []);

  const handleToggleEditMode = useCallback(() => {
    const next = !editMode;
    setEditMode(next);
    if (!next) setSelectedCorner(null);
    void sendActor<ActorSnapshot>("SETEDITMODE", next).then((snap) => {
      if (snap) lastRevisionRef.current = snap.revision;
    });
  }, [editMode]);

  const handleImportSteamVr = useCallback(() => {
    const quads = readSteamVrCollisionBounds();
    if (!quads || quads.length === 0) {
      flashStatus("SteamVR bounds unavailable (no active VR chaperone)");
      toastStore.pushToast({
        title: "Better Boundary",
        content: "SteamVR chaperone bounds unavailable right now.",
        tone: "warning",
        hud: {},
      });
      return;
    }
    const poly = extractPolygonFromSteamVrQuads(quads);
    if (poly.length < 3) {
      flashStatus("Could not extract polygon from SteamVR bounds");
      return;
    }
    pushUndo(pointsRef.current);
    setSelectedCorner(null);
    const anchorToRaw = playspaceFrame.active ? Array.from(playspaceFrame.petplayToRaw) : null;
    updateConfig({ points: poly, anchorToRaw });
    flashStatus(`Imported ${poly.length}-corner playspace from SteamVR`);
    toastStore.pushToast({
      title: "Better Boundary",
      content: `Imported ${poly.length}-corner SteamVR playspace.`,
      hud: { icon: "📐" },
    });
  }, [flashStatus, pushUndo, updateConfig]);

  const handleScalePlayspace = useCallback((sx: number, sz: number) => {
    pushUndo(pointsRef.current);
    const next = scalePolygon(pointsRef.current, sx, sz);
    updateConfig({ points: next });
  }, [pushUndo, updateConfig]);

  const handleRotatePlayspace = useCallback((deg: number) => {
    pushUndo(pointsRef.current);
    const next = rotatePolygon(pointsRef.current, (deg * Math.PI) / 180);
    updateConfig({ points: next });
  }, [pushUndo, updateConfig]);

  const handleSetRectPreset = useCallback((w: number, d: number) => {
    pushUndo(pointsRef.current);
    const c = polygonCentroid(pointsRef.current);
    const next = makeRectPolygon(w, d, c.x, c.z);
    setSelectedCorner(null);
    updateConfig({ points: next });
    flashStatus(`Set ${w}m x ${d}m rectangle playspace`);
  }, [flashStatus, pushUndo, updateConfig]);

  const handleMoveCorner = useCallback((index: number, x: number, z: number) => {
    if (!draggingRef.current) {
      draggingRef.current = true;
      pushUndo(pointsRef.current);
    }
    setConfig((prev) => {
      const nextPts = prev.points.map((p, i) => (i === index ? { x, z } : p));
      pointsRef.current = nextPts;
      return { ...prev, points: nextPts };
    });
  }, [pushUndo]);

  const handleCommitDrag = useCallback(() => {
    draggingRef.current = false;
    const patch: Partial<BoundaryConfig> = { points: pointsRef.current };
    if (!config.anchorToRaw && playspaceFrame.active) {
      patch.anchorToRaw = Array.from(playspaceFrame.petplayToRaw);
    }
    updateConfig(patch);
  }, [config.anchorToRaw, updateConfig]);

  const handleInsertCorner = useCallback((afterIndex: number, x: number, z: number) => {
    pushUndo(pointsRef.current);
    const next = [...pointsRef.current];
    next.splice(afterIndex + 1, 0, { x, z });
    setSelectedCorner(afterIndex + 1);
    updateConfig({ points: next });
    flashStatus(`Inserted corner #${afterIndex + 2}`);
  }, [flashStatus, pushUndo, updateConfig]);

  const handleDeleteSelectedCorner = useCallback(() => {
    if (selectedCorner === null || pointsRef.current.length <= 3) return;
    pushUndo(pointsRef.current);
    const next = pointsRef.current.filter((_, i) => i !== selectedCorner);
    setSelectedCorner(null);
    updateConfig({ points: next });
    flashStatus(`Deleted corner (${next.length} remaining)`);
  }, [flashStatus, pushUndo, selectedCorner, updateConfig]);

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1]!;
      updateConfig({ points: last });
      flashStatus("Undid last playspace edit");
      return prev.slice(0, -1);
    });
  }, [flashStatus, updateConfig]);

  const handleResetDefaults = useCallback(() => {
    pushUndo(pointsRef.current);
    setSelectedCorner(null);
    setEditMode(false);
    void sendActor<ActorSnapshot>("RESETDEFAULTS").then((snap) => {
      if (snap) {
        lastRevisionRef.current = snap.revision;
        setConfig(snap.config);
        setProfiles(snap.profiles ?? []);
        setEditMode(snap.editMode);
      }
    });
    flashStatus("Reset Better Boundary to defaults");
  }, [flashStatus, pushUndo]);

  const handleSaveProfile = useCallback((name?: string, id?: string) => {
    if (!config.anchorToRaw && playspaceFrame.active) {
      const anchorToRaw = Array.from(playspaceFrame.petplayToRaw);
      void sendActor<ActorSnapshot>("UPDATECONFIG", { anchorToRaw }).then(() =>
        sendActor<ActorSnapshot>("SAVEPROFILE", { name, id })
      ).then((snap) => {
        if (snap) {
          lastRevisionRef.current = snap.revision;
          setConfig(snap.config);
          setProfiles(snap.profiles ?? []);
          flashStatus(name ? `Saved profile "${name}"` : "Saved current configuration");
        }
      });
      return;
    }
    void sendActor<ActorSnapshot>("SAVEPROFILE", { name, id }).then((snap) => {
      if (snap) {
        lastRevisionRef.current = snap.revision;
        setProfiles(snap.profiles ?? []);
        flashStatus(name ? `Saved profile "${name}"` : "Saved current configuration");
      }
    });
  }, [config.anchorToRaw, flashStatus]);

  const handleLoadProfile = useCallback((id: string, name: string) => {
    pushUndo(pointsRef.current);
    setSelectedCorner(null);
    void sendActor<ActorSnapshot>("LOADPROFILE", { id }).then((snap) => {
      if (snap) {
        lastRevisionRef.current = snap.revision;
        setConfig(snap.config);
        setProfiles(snap.profiles ?? []);
        flashStatus(`Loaded profile "${name}"`);
      }
    });
  }, [flashStatus, pushUndo]);

  const handleDeleteProfile = useCallback((id: string, name: string) => {
    void sendActor<ActorSnapshot>("DELETEPROFILE", { id }).then((snap) => {
      if (snap) {
        lastRevisionRef.current = snap.revision;
        setProfiles(snap.profiles ?? []);
        flashStatus(`Deleted profile "${name}"`);
      }
    });
  }, [flashStatus]);

  return (
    <>
      <BoundaryMesh
        config={config}
        editMode={editMode}
        telemetryRef={telemetryRef}
      />

      {editMode && (
        <EditHandles
          points={config.points}
          anchorToRaw={config.anchorToRaw}
          floorY={config.floorY}
          selectedIndex={selectedCorner}
          onSelect={setSelectedCorner}
          onMoveCorner={handleMoveCorner}
          onInsertCorner={handleInsertCorner}
          onCommit={handleCommitDrag}
        />
      )}

      <BoundaryMenuPanel
        open={panelOpen}
        config={config}
        profiles={profiles}
        editMode={editMode}
        selectedCorner={selectedCorner}
        canUndo={undoStack.length > 0}
        statusText={statusText}
        telemetryRef={telemetryRef}
        onClose={handleClose}
        onUpdate={updateConfig}
        onToggleEditMode={handleToggleEditMode}
        onImportSteamVr={handleImportSteamVr}
        onScalePlayspace={handleScalePlayspace}
        onRotatePlayspace={handleRotatePlayspace}
        onSetRectPreset={handleSetRectPreset}
        onDeleteSelectedCorner={handleDeleteSelectedCorner}
        onUndo={handleUndo}
        onResetDefaults={handleResetDefaults}
        onSaveProfile={handleSaveProfile}
        onLoadProfile={handleLoadProfile}
        onDeleteProfile={handleDeleteProfile}
      />
    </>
  );
}
