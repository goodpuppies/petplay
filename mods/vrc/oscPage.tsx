/**
 * Settings → OSC: VRChat's OSCQuery link, world origin and avatar parameters (moved out of
 * `settingsWindow.tsx`). Reads the `vrchatLink` and `origin` actors over the control plane.
 */
import React, { useCallback, useEffect, useState } from "react";
import { Cell, Grid } from "@petplay/classes/environment/ui/grid.tsx";
import {
  Badge,
  Buttons,
  SettingCell,
  SettingsPage,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import { getAgentReplBaseUrl } from "@petplay/classes/utils.ts";
import { pushToast } from "@petplay/classes/environment/toastStore.ts";

type CameraOriginHealth = {
  driverRunning?: boolean;
  oscPort?: number | null;
  oscQueryRequests?: number;
  /** classes/oscQuery/oscQueryLink.ts OscQueryLinkStatus (the fields this page reads). */
  osc?: {
    mdnsListening?: boolean;
    connected?: boolean;
    receiving?: boolean;
    silent?: boolean;
    targetName?: string | null;
    packets?: number;
    lastPacketAgeMs?: number | null;
  } | null;
  /** The worn avatar's GPS (`avatarGps.ts`). */
  avatarGps?: "works" | "silent" | "missing" | null;
  hasLatestCameraPose?: boolean;
  hasPositionEstimate?: boolean;
  positionSampleCount?: number;
  cameraOrbitRunning?: boolean;
  assignedWebxr?: boolean;
  lastDebugPostAt?: number;
};

type VrcOriginHealth = {
  running?: boolean;
  hasOrigin?: boolean;
  originSource?: string | null;
  worldPose?: {
    source?: string;
    position?: [number, number, number];
    yawRad?: number;
  } | null;
  lockMode?: string;
  lockErrorMeters?: number;
  lockBreakCount?: number;
  originChangeCount?: number;
  assignedVrc?: boolean;
  assignedHmd?: boolean;
};

type OscLiveSnapshot = {
  camera: CameraOriginHealth | null;
  origin: VrcOriginHealth | null;
  params: Record<string, number> | null;
  error: string | null;
  updatedAt: number;
};

export default function OscPage(
  { showGuides, active = true }: { showGuides: boolean; active?: boolean },
) {
  const [snap, setSnap] = useState<OscLiveSnapshot>({
    camera: null,
    origin: null,
    params: null,
    error: null,
    updatedAt: 0,
  });
  const [busy, setBusy] = useState<"reannounce" | "reload" | null>(null);

  const poll = useCallback(async (signal?: AbortSignal) => {
    const base = getAgentReplBaseUrl();
    try {
      const [camRes, origRes, paramsRes] = await Promise.all([
        fetch(`${base}/health/actor?actor=vrchatLink`, { signal }).then((r) => r.json()).catch(
          () => null,
        ),
        fetch(`${base}/health/actor?actor=origin`, { signal }).then((r) => r.json()).catch(() =>
          null
        ),
        fetch(`${base}/message`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            target: "vrchatLink",
            type: "GETCUSTOMOBJECTSYNCCOORDINATE",
            reply: true,
            timeoutMs: 1500,
          }),
          signal,
        }).then((r) => r.json()).catch(() => null),
      ]);
      if (signal?.aborted) return;
      const camera = camRes?.ok ? (camRes.health?.details as CameraOriginHealth ?? null) : null;
      const origin = origRes?.ok ? (origRes.health?.details as VrcOriginHealth ?? null) : null;
      const params = paramsRes?.ok && paramsRes.result && typeof paramsRes.result === "object"
        ? (paramsRes.result as Record<string, number>)
        : null;
      const error = camera == null && origin == null ? "Can't reach PetPlay service" : null;
      setSnap({ camera, origin, params, error, updatedAt: Date.now() });
    } catch (err) {
      if (signal?.aborted) return;
      setSnap((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : String(err),
        updatedAt: Date.now(),
      }));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    const ac = new AbortController();
    void poll(ac.signal);
    const id = setInterval(() => {
      void poll(ac.signal);
    }, 1000);
    return () => {
      ac.abort();
      clearInterval(id);
    };
  }, [active, poll]);

  const handleReannounce = async () => {
    if (busy) return;
    setBusy("reannounce");
    const base = getAgentReplBaseUrl();
    try {
      // Withdraws the advertisement and publishes it under a fresh name; VRChat reads it again.
      const res = await fetch(`${base}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          target: "vrchatLink",
          type: "REANNOUNCECAMERAORIGIN",
          reply: true,
          timeoutMs: 5000,
        }),
      }).then((r) => r.json());
      pushToast({
        source: "OSC",
        title: res?.result === true
          ? "Reconnected to VRChat OSC"
          : "Still looking for VRChat",
        tone: "info",
        hud: { icon: res?.result === true ? "✅" : "🔎" },
      });
    } catch (err) {
      pushToast({
        source: "OSC",
        title: `Reconnect failed: ${err instanceof Error ? err.message : String(err)}`,
        tone: "warning",
        hud: {},
      });
    } finally {
      setBusy(null);
      setTimeout(() => void poll(), 400);
    }
  };

  const handleReloadOsc = async () => {
    if (busy) return;
    setBusy("reload");
    const base = getAgentReplBaseUrl();
    try {
      const res = await fetch(`${base}/reload`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ actor: "vrchatLink" }),
      }).then((r) => r.json());
      if (res?.ok) {
        pushToast({ source: "OSC", title: "Restarted VRChat OSC link", tone: "info", hud: { icon: "🔄" } });
      } else {
        pushToast({
          source: "OSC",
          title: `Reload failed: ${res?.error ?? "unknown"}`,
          tone: "warning",
          hud: {},
        });
      }
    } catch (err) {
      pushToast({
        source: "OSC",
        title: `Reload failed: ${err instanceof Error ? err.message : String(err)}`,
        tone: "warning",
        hud: {},
      });
    } finally {
      setBusy(null);
      setTimeout(() => void poll(), 600);
    }
  };

  const cam = snap.camera;
  const orig = snap.origin;
  const paramKeys = snap.params ? Object.keys(snap.params) : [];
  const driverRunning = cam?.driverRunning ?? false;
  const oscRequests = cam?.oscQueryRequests ?? 0;
  const oscPort = cam?.oscPort;
  const link = cam?.osc ?? null;
  const vrchatFound = link?.connected ?? false;
  // Packets are the proof: VRChat reading our HOST_INFO does not mean its datagrams reach us.
  const receiving = link?.receiving ?? false;
  const packetAge = link?.lastPacketAgeMs;
  const vrchatLabel = link?.targetName ? link.targetName.split(".")[0] : "VRChat";

  const driverTone = !driverRunning || (vrchatFound && link?.silent)
    ? "danger"
    : receiving
    ? "accent"
    : "muted";
  const driverBadge = !driverRunning
    ? "OFFLINE"
    : receiving
    ? "CONNECTED"
    : vrchatFound
    ? (link?.silent ? "SILENT" : "IDLE")
    : "WAITING";
  const driverDesc = snap.error
    ? snap.error
    : !driverRunning
    ? "Stopped — press Reconnect or Restart"
    : !vrchatFound
    ? link?.mdnsListening === false
      ? "Discovery port busy — retrying"
      : "Looking for VRChat (is OSC enabled in VRChat?)"
    : `${vrchatLabel} · UDP :${oscPort ?? "?"} · ${link?.packets ?? 0} packets` +
      (receiving
        ? ""
        : packetAge != null
        ? ` · last ${Math.round(packetAge / 1000)}s ago`
        : ` · none yet (${oscRequests} request${oscRequests === 1 ? "" : "s"})`);

  const hasOrigin = orig?.hasOrigin ?? false;
  const pos = orig?.worldPose?.position;
  const yawRad = orig?.worldPose?.yawRad;
  const yawDeg = typeof yawRad === "number" ? Math.round((yawRad * 180) / Math.PI) : null;
  const originDesc = hasOrigin && pos
    ? `${orig?.originSource ?? "origin"} · (${pos[0].toFixed(2)}, ${pos[1].toFixed(2)}, ${
      pos[2].toFixed(2)
    })${yawDeg != null ? ` · yaw ${yawDeg}°` : ""}`
    : orig
    ? cam?.avatarGps === "missing"
      ? "This avatar has no PetPlay GPS"
      : cam?.avatarGps === "silent"
      ? "Your avatar's GPS sends no position"
      : "Waiting for world position from your avatar"
    : "World tracking not running";

  const lockMode = orig?.lockMode ?? "none";
  const lockErrCm = typeof orig?.lockErrorMeters === "number"
    ? (orig.lockErrorMeters * 100).toFixed(1)
    : "0.0";
  const lockDesc = orig
    ? `${orig.originChangeCount ?? 0} updates · ${
      orig.lockBreakCount ?? 0
    } breaks · err ${lockErrCm}cm`
    : "No tracking data yet";
  const lockTone = lockMode === "locked" ? "accent" : "muted";

  const hasPetPlayParams = paramKeys.some((k) => k.includes("/PetPlay/Origin/"));
  const hasCustomSyncParams = paramKeys.some((k) => k.includes("/CustomObjectSync/"));
  const paramSource = hasPetPlayParams
    ? "PetPlay/Origin"
    : hasCustomSyncParams
    ? "CustomObjectSync"
    : "None received";
  const paramDesc = paramKeys.length > 0
    ? `Active namespace: ${paramSource}`
    : "No avatar parameters received yet";

  const cameraDesc = cam
    ? `Pose: ${cam.hasLatestCameraPose ? "receiving" : "none"} · ${
      cam.positionSampleCount ?? 0
    } samples · ${cam.assignedWebxr ? "linked" : "unlinked"}`
    : "Camera tracking not running";

  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell row={0} title="VRChat OSC" hint={driverDesc} controlCols={4}>
        <Grid cols={2} rows={1} padding={0}>
          <Cell col={0} row={0}>
            <Badge label={driverBadge} tone={driverTone} />
          </Cell>
          <Cell col={1} row={0}>
            <Buttons
              buttons={[{
                label: busy === "reannounce" ? "WORKING" : "RECONNECT",
                disabled: busy != null,
                onClick: () => void handleReannounce(),
              }]}
            />
          </Cell>
        </Grid>
      </SettingCell>
      <SettingCell row={1} title="World Origin" hint={originDesc} controlCols={2}>
        <Badge label={hasOrigin ? "TRACKING" : "NO FIX"} tone={hasOrigin ? "accent" : "muted"} />
      </SettingCell>
      <SettingCell row={2} title="Origin Lock" hint={lockDesc} controlCols={2}>
        <Badge label={lockMode.toUpperCase()} tone={lockTone} />
      </SettingCell>
      <SettingCell row={3} title="Avatar Parameters" hint={paramDesc} controlCols={2}>
        <Badge
          label={`${paramKeys.length} KEYS`}
          tone={paramKeys.length > 0 ? "accent" : "muted"}
        />
      </SettingCell>
      <SettingCell row={4} title="Camera & Restart" hint={cameraDesc} controlCols={4}>
        <Buttons
          buttons={[
            { label: "REFRESH", disabled: busy != null, onClick: () => void poll() },
            {
              label: busy === "reload" ? "RESTARTING" : "RESTART",
              tone: "danger",
              disabled: busy != null,
              onClick: () => void handleReloadOsc(),
            },
          ]}
        />
      </SettingCell>
    </SettingsPage>
  );
}
