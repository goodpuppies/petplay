import React, { useEffect, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useThree } from "@react-three/fiber/webgpu";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { GrabBox, GRABBOX_CHROME_THICKNESS } from "@petplay/classes/environment/grabbox.tsx";
import { placeInFrontOfGaze } from "@petplay/classes/environment/gazePlacement.ts";
import { Icon, type IconName } from "@petplay/classes/environment/ui/icons.tsx";
import { Text } from "@petplay/classes/environment/ui/text.tsx";
import { headsetIsWireless } from "@petplay/classes/headsetConnection.ts";
import { polygonBounds } from "./geometry.ts";
import type { LiveTelemetry } from "./boundaryMesh.tsx";
import {
  type AltitudeMode,
  type BoundaryConfig,
  boundaryIsOn,
  boundaryOnPatch,
  COLOR_SWATCHES,
  type FloorEffect,
  type SavedProfile,
  type WallStyle,
  type WallTriggerMode,
} from "./types.ts";

const PIXEL_SIZE = 0.00084;
const W = 760;
const H = 580;
const W_M = W * PIXEL_SIZE;
const H_M = H * PIXEL_SIZE;
const DEPTH_M = 0.024;

const _headPos = new THREE.Vector3();
const _headQuat = new THREE.Quaternion();

const THEME = {
  bg: "#0d121d",
  panel: "#141b2b",
  card: "#1b2438",
  border: "#2a3754",
  accent: "#28b8d9",
  accentBg: "#153848",
  accentBorder: "#56e1ff",
  warn: "#d99228",
  warnBg: "#422d12",
  danger: "#c93e54",
  dangerBg: "#3d1822",
  success: "#2ca676",
  text: "#f0f5ff",
  dim: "#9aa8c7",
  muted: "#657496",
};

type Tab = "general" | "floor" | "walls" | "reorient" | "playspace" | "profiles";

function Btn({
  label,
  icon,
  active = false,
  warn = false,
  danger = false,
  disabled = false,
  grow = false,
  compact = false,
  onClick,
}: {
  label?: string;
  icon?: IconName;
  active?: boolean;
  warn?: boolean;
  danger?: boolean;
  disabled?: boolean;
  grow?: boolean;
  compact?: boolean;
  onClick: () => void;
}) {
  const bg = disabled
    ? "#131926"
    : danger
    ? THEME.danger
    : warn
    ? THEME.warn
    : active
    ? THEME.accent
    : THEME.card;
  const border = disabled
    ? "#1f2940"
    : danger
    ? "#ee6b7f"
    : warn
    ? "#ffc46b"
    : active
    ? THEME.accentBorder
    : THEME.border;
  const fg = disabled ? THEME.muted : active || warn || danger ? "#09101a" : THEME.text;
  return (
    <Container
      flexGrow={grow ? 1 : 0}
      paddingX={compact ? 10 : 13}
      paddingY={compact ? 6 : 8}
      gap={6}
      borderRadius={8}
      backgroundColor={bg}
      backgroundOpacity={1}
      borderWidth={1.5}
      borderColor={border}
      flexDirection="row"
      alignItems="center"
      justifyContent="center"
      onClick={disabled ? undefined : onClick}
    >
      {icon ? <Icon name={icon} size={compact ? 14 : 16} color={fg} /> : null}
      {label ? <Text color={fg} fontSize={compact ? 12 : 13}>{label}</Text> : null}
    </Container>
  );
}

function StepperRow({
  label,
  hint,
  valueText,
  onDec,
  onInc,
  extra,
}: {
  label: string;
  hint?: string;
  valueText: string;
  onDec: () => void;
  onInc: () => void;
  extra?: React.ReactNode;
}) {
  return (
    <Container
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
      paddingX={12}
      paddingY={8}
      borderRadius={8}
      backgroundColor={THEME.panel}
      backgroundOpacity={1}
      borderWidth={1}
      borderColor={THEME.border}
      gap={10}
    >
      <Container flexDirection="column" flexGrow={1} gap={2}>
        <Text color={THEME.text} fontSize={13}>{label}</Text>
        {hint ? <Text color={THEME.dim} fontSize={11}>{hint}</Text> : null}
      </Container>
      <Container flexDirection="row" alignItems="center" gap={6}>
        {extra}
        <Btn label="-" compact onClick={onDec} />
        <Container
          minWidth={76}
          paddingX={8}
          paddingY={5}
          borderRadius={6}
          backgroundColor={THEME.bg}
          backgroundOpacity={1}
          alignItems="center"
          justifyContent="center"
        >
          <Text color={THEME.accentBorder} fontSize={12}>{valueText}</Text>
        </Container>
        <Btn label="+" compact onClick={onInc} />
      </Container>
    </Container>
  );
}

function ToggleRow({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <Container
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
      paddingX={12}
      paddingY={8}
      borderRadius={8}
      backgroundColor={THEME.panel}
      backgroundOpacity={1}
      borderWidth={1}
      borderColor={THEME.border}
      gap={10}
    >
      <Container flexDirection="column" flexGrow={1} gap={2}>
        <Text color={THEME.text} fontSize={13}>{label}</Text>
        {hint ? <Text color={THEME.dim} fontSize={11}>{hint}</Text> : null}
      </Container>
      <Btn
        label={value ? "ON" : "OFF"}
        active={value}
        compact
        onClick={() => onChange(!value)}
      />
    </Container>
  );
}

function ColorSwatchRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (hex: string) => void;
}) {
  return (
    <Container
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
      paddingX={12}
      paddingY={8}
      borderRadius={8}
      backgroundColor={THEME.panel}
      backgroundOpacity={1}
      borderWidth={1}
      borderColor={THEME.border}
      gap={10}
    >
      <Text color={THEME.text} fontSize={13}>{label}</Text>
      <Container flexDirection="row" gap={7} alignItems="center">
        {COLOR_SWATCHES.map((s) => {
          const selected = value.toLowerCase() === s.hex.toLowerCase();
          return (
            <Container
              key={s.hex}
              width={26}
              height={26}
              borderRadius={13}
              backgroundColor={s.hex}
              backgroundOpacity={1}
              borderWidth={selected ? 3 : 1.5}
              borderColor={selected ? "#ffffff" : "#1c2538"}
              onClick={() => onChange(s.hex)}
            />
          );
        })}
      </Container>
    </Container>
  );
}

export function BoundaryMenuPanel({
  open,
  config,
  profiles,
  editMode,
  selectedCorner,
  canUndo,
  statusText,
  telemetryRef,
  onClose,
  onUpdate,
  onToggleEditMode,
  onImportSteamVr,
  onScalePlayspace,
  onRotatePlayspace,
  onSetRectPreset,
  onDeleteSelectedCorner,
  onUndo,
  onResetDefaults,
  onSaveProfile,
  onLoadProfile,
  onDeleteProfile,
}: {
  open: boolean;
  config: BoundaryConfig;
  profiles: SavedProfile[];
  editMode: boolean;
  selectedCorner: number | null;
  canUndo: boolean;
  statusText: string;
  telemetryRef: React.MutableRefObject<LiveTelemetry>;
  onClose: () => void;
  onUpdate: (patch: Partial<BoundaryConfig>) => void;
  onToggleEditMode: () => void;
  onImportSteamVr: () => void;
  onScalePlayspace: (sx: number, sz: number) => void;
  onRotatePlayspace: (deg: number) => void;
  onSetRectPreset: (w: number, d: number) => void;
  onDeleteSelectedCorner: () => void;
  onUndo: () => void;
  onResetDefaults: () => void;
  onSaveProfile: (name?: string, id?: string) => void;
  onLoadProfile: (id: string, name: string) => void;
  onDeleteProfile: (id: string, name: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("general");
  const [telemetry, setTelemetry] = useState<LiveTelemetry>({
    headX: 0,
    headY: 1.5,
    headZ: 0,
    lookDownDeg: 0,
    headYawDeg: 0,
    trackedDeviceCount: 1,
  });
  const groupRef = useRef<THREE.Group>(null);
  const placed = useRef(false);
  const camera = useThree((s) => s.camera);
  const renderer = useThree((s) => s.renderer);

  useEffect(() => {
    if (!open) {
      placed.current = false;
      return;
    }
    const id = setInterval(() => {
      setTelemetry({ ...telemetryRef.current });
    }, 200);
    return () => clearInterval(id);
  }, [open, telemetryRef]);

  useEffect(() => {
    if (!open || placed.current) return;
    const node = groupRef.current;
    if (!node) return;
    const xr = (renderer as unknown as {
      xr?: { getCamera?: (cam: THREE.Camera) => THREE.Camera };
    }).xr;
    const head = Deno.args.includes("--desktop")
      ? camera
      : xr?.getCamera?.(camera as unknown as THREE.Camera) ?? camera;
    head.updateWorldMatrix(true, false);
    head.getWorldPosition(_headPos);
    head.getWorldQuaternion(_headQuat);
    placeInFrontOfGaze(_headPos, _headQuat, 0.95, -0.04, node.position, node.quaternion);
    node.updateMatrixWorld(true);
    placed.current = true;
  }, [open, camera, renderer]);

  if (!open) return null;

  const bounds = polygonBounds(config.points);
  const wireless = headsetIsWireless();
  const on = boundaryIsOn(config, wireless);
  const adj = (v: number, delta: number, min: number, max: number) =>
    Math.round(Math.min(max, Math.max(min, v + delta)) * 1000) / 1000;

  return (
    <group
      ref={groupRef}
      userData={{ modWindowOverlay: "better-boundary", blockGameInput: true }}
    >
      <GrabBox
        manipulationTargetRef={groupRef}
        width={W_M}
        height={H_M}
        depth={DEPTH_M}
        shellRayPickable={false}
        grabFilter={(e) => e.pointerType !== "ray" && e.pointerType !== "poker"}
      >
        <group
          position={[0, 0, DEPTH_M * 0.5 - GRABBOX_CHROME_THICKNESS * 0.5]}
          userData={{ bridge: { kind: "skip" } }}
          {...({ pointerEventsType: { deny: "grab" } } as Record<string, unknown>)}
        >
          <Container
            pixelSize={PIXEL_SIZE}
            width={W}
            height={H}
            padding={18}
            gap={12}
            borderRadius={16}
            backgroundColor={THEME.bg}
            backgroundOpacity={0.97}
            borderWidth={2}
            borderColor={editMode ? THEME.warn : THEME.border}
            flexDirection="column"
          >
            {/* Header */}
            <Container
              flexDirection="row"
              alignItems="center"
              justifyContent="space-between"
              gap={10}
            >
              <Container flexDirection="row" alignItems="center" gap={10}>
                <Icon name="fullscreen" size={22} color={THEME.accentBorder} />
                <Container flexDirection="column" gap={1}>
                  <Text color={THEME.text} fontSize={18}>BETTER BOUNDARY</Text>
                  <Text color={THEME.dim} fontSize={11}>
                    {`${bounds.width.toFixed(2)}m x ${bounds.depth.toFixed(2)}m | ${config.points.length} corners | Space-Move Safe`}
                  </Text>
                </Container>
              </Container>
              <Container flexDirection="row" alignItems="center" gap={8}>
                <Btn
                  label={on ? "ACTIVE" : "OFF"}
                  active={on}
                  compact
                  onClick={() => onUpdate(boundaryOnPatch(!on, wireless))}
                />
                <Btn
                  label={editMode ? "DONE EDIT" : "EDIT"}
                  warn={editMode}
                  compact
                  onClick={onToggleEditMode}
                />
                <Btn icon="close" compact onClick={onClose} />
              </Container>
            </Container>

            {/* Tab bar */}
            <Container flexDirection="row" gap={6}>
              <Btn
                label="General"
                icon="tune"
                active={tab === "general"}
                compact
                grow
                onClick={() => setTab("general")}
              />
              <Btn
                label="Floor"
                icon="layers"
                active={tab === "floor"}
                compact
                grow
                onClick={() => setTab("floor")}
              />
              <Btn
                label="Walls"
                icon="grid_view"
                active={tab === "walls"}
                compact
                grow
                onClick={() => setTab("walls")}
              />
              <Btn
                label="Reorient"
                icon="visibility"
                active={tab === "reorient"}
                compact
                grow
                onClick={() => setTab("reorient")}
              />
              <Btn
                label="Playspace"
                icon="open_with"
                active={tab === "playspace"}
                compact
                grow
                onClick={() => setTab("playspace")}
              />
              <Btn
                label="Profiles"
                icon="save"
                active={tab === "profiles"}
                compact
                grow
                onClick={() => setTab("profiles")}
              />
            </Container>

            {/* Tab body */}
            <Container flexDirection="column" flexGrow={1} gap={8}>
              {tab === "general" && (
                <>
                  <ToggleRow
                    label="Show on Wireless Headsets"
                    hint={`Current headset: ${wireless ? "wireless" : "wired"}`}
                    value={config.showOnWireless}
                    onChange={(showOnWireless) => onUpdate({ showOnWireless })}
                  />

                  <ToggleRow
                    label="Hide Walls by Head Altitude"
                    hint={`Live Head Y: ${telemetry.headY.toFixed(2)}m (never overrides Always Show Floor)`}
                    value={config.altitudeHideEnabled}
                    onChange={(altitudeHideEnabled) => onUpdate({ altitudeHideEnabled })}
                  />

                  <Container
                    flexDirection="row"
                    alignItems="center"
                    justifyContent="space-between"
                    paddingX={12}
                    paddingY={8}
                    borderRadius={8}
                    backgroundColor={THEME.panel}
                    backgroundOpacity={1}
                    borderWidth={1}
                    borderColor={THEME.border}
                  >
                    <Text color={THEME.text} fontSize={13}>Altitude Hide Mode</Text>
                    <Container flexDirection="row" gap={8}>
                      {(["below", "above"] as AltitudeMode[]).map((mode) => (
                        <Btn
                          key={mode}
                          label={mode === "below" ? "Hide Below" : "Hide Above"}
                          active={config.altitudeMode === mode}
                          compact
                          onClick={() => onUpdate({ altitudeMode: mode })}
                        />
                      ))}
                    </Container>
                  </Container>

                  <StepperRow
                    label="Altitude Threshold"
                    hint="Head height where boundary fades out"
                    valueText={`${config.altitudeThreshold.toFixed(2)}m`}
                    onDec={() =>
                      onUpdate({ altitudeThreshold: adj(config.altitudeThreshold, -0.05, 0.2, 2.6) })}
                    onInc={() =>
                      onUpdate({ altitudeThreshold: adj(config.altitudeThreshold, 0.05, 0.2, 2.6) })}
                    extra={
                      <Btn
                        label="Use Head"
                        compact
                        onClick={() => {
                          const offset = config.altitudeMode === "below" ? 0.03 : -0.03;
                          const next = Math.round(
                            Math.min(2.6, Math.max(0.2, telemetry.headY + offset)) * 100,
                          ) / 100;
                          onUpdate({ altitudeThreshold: next });
                        }}
                      />
                    }
                  />

                  <StepperRow
                    label="Altitude Fade Band"
                    hint="Smooth transition range around threshold"
                    valueText={`${Math.round(config.altitudeFadeBand * 100)}cm`}
                    onDec={() =>
                      onUpdate({ altitudeFadeBand: adj(config.altitudeFadeBand, -0.05, 0.02, 0.8) })}
                    onInc={() =>
                      onUpdate({ altitudeFadeBand: adj(config.altitudeFadeBand, 0.05, 0.02, 0.8) })}
                  />

                  <Container flexDirection="row" gap={8}>
                    <Btn
                      label="Import SteamVR Playspace"
                      icon="refresh"
                      grow
                      onClick={onImportSteamVr}
                    />
                    <Btn
                      label={editMode ? "Exit VR Edit Mode" : "Enter VR Edit Mode"}
                      icon="open_with"
                      warn={editMode}
                      grow
                      onClick={onToggleEditMode}
                    />
                  </Container>
                </>
              )}

              {tab === "floor" && (
                <>
                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Floor Line"
                        value={config.floorEnabled}
                        onChange={(floorEnabled) => onUpdate({ floorEnabled })}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Always Show Floor"
                        value={config.floorAlwaysShow}
                        onChange={(floorAlwaysShow) => onUpdate({ floorAlwaysShow })}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Room Origin"
                        value={config.originAlwaysShow}
                        onChange={(originAlwaysShow) => onUpdate({ originAlwaysShow })}
                      />
                    </Container>
                  </Container>

                  <Container
                    flexDirection="row"
                    alignItems="center"
                    justifyContent="space-between"
                    paddingX={12}
                    paddingY={8}
                    borderRadius={8}
                    backgroundColor={THEME.panel}
                    backgroundOpacity={1}
                    borderWidth={1}
                    borderColor={THEME.border}
                    gap={6}
                  >
                    <Text color={THEME.text} fontSize={13}>Floor Effect</Text>
                    <Container flexDirection="row" gap={6}>
                      {(["peripheral", "solid", "proximity", "pulse", "dashed"] as FloorEffect[])
                        .map((eff) => (
                          <Btn
                            key={eff}
                            label={eff.charAt(0).toUpperCase() + eff.slice(1)}
                            active={config.floorEffect === eff}
                            compact
                            onClick={() => onUpdate({ floorEffect: eff })}
                          />
                        ))}
                    </Container>
                  </Container>

                  {config.floorEffect === "peripheral" && (
                    <>
                      <Container flexDirection="row" gap={8}>
                        <Container flexGrow={1}>
                          <StepperRow
                            label="Filter Cone"
                            valueText={`${Math.round(config.gazeFilterAngleDeg)} deg`}
                            onDec={() =>
                              onUpdate({
                                gazeFilterAngleDeg: adj(config.gazeFilterAngleDeg, -3, 5, 85),
                              })}
                            onInc={() =>
                              onUpdate({
                                gazeFilterAngleDeg: adj(config.gazeFilterAngleDeg, 3, 5, 85),
                              })}
                          />
                        </Container>
                        <Container flexGrow={1}>
                          <StepperRow
                            label="Edge Fade"
                            valueText={`${Math.round(config.gazeFilterSoftnessDeg)} deg`}
                            onDec={() =>
                              onUpdate({
                                gazeFilterSoftnessDeg: adj(
                                  config.gazeFilterSoftnessDeg,
                                  -1,
                                  1,
                                  25,
                                ),
                              })}
                            onInc={() =>
                              onUpdate({
                                gazeFilterSoftnessDeg: adj(config.gazeFilterSoftnessDeg, 1, 1, 25),
                              })}
                          />
                        </Container>
                      </Container>
                      <StepperRow
                        label="Close-Range Reveal Distance"
                        hint="Shows line in center vision once you get this close"
                        valueText={`${config.gazeOverrideDistance.toFixed(2)}m`}
                        onDec={() =>
                          onUpdate({
                            gazeOverrideDistance: adj(config.gazeOverrideDistance, -0.05, 0.1, 2.5),
                          })}
                        onInc={() =>
                          onUpdate({
                            gazeOverrideDistance: adj(config.gazeOverrideDistance, 0.05, 0.1, 2.5),
                          })}
                      />
                    </>
                  )}

                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Line Width"
                        valueText={`${Math.round(config.floorWidth * 1000)}mm`}
                        onDec={() =>
                          onUpdate({ floorWidth: adj(config.floorWidth, -0.005, 0.008, 0.15) })}
                        onInc={() =>
                          onUpdate({ floorWidth: adj(config.floorWidth, 0.005, 0.008, 0.15) })}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Opacity"
                        valueText={`${Math.round(config.floorOpacity * 100)}%`}
                        onDec={() =>
                          onUpdate({ floorOpacity: adj(config.floorOpacity, -0.05, 0.05, 1.0) })}
                        onInc={() =>
                          onUpdate({ floorOpacity: adj(config.floorOpacity, 0.05, 0.05, 1.0) })}
                      />
                    </Container>
                  </Container>

                  <ColorSwatchRow
                    label="Floor Color"
                    value={config.floorColor}
                    onChange={(floorColor) => onUpdate({ floorColor })}
                  />
                </>
              )}

              {tab === "walls" && (
                <>
                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Boundary Walls"
                        value={config.wallEnabled}
                        onChange={(wallEnabled) => onUpdate({ wallEnabled })}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Always Show Walls"
                        value={config.wallAlwaysShow}
                        onChange={(wallAlwaysShow) => onUpdate({ wallAlwaysShow })}
                      />
                    </Container>
                  </Container>

                  <Container
                    flexDirection="row"
                    alignItems="center"
                    justifyContent="space-between"
                    paddingX={12}
                    paddingY={8}
                    borderRadius={8}
                    backgroundColor={THEME.panel}
                    backgroundOpacity={1}
                    borderWidth={1}
                    borderColor={THEME.border}
                  >
                    <Text color={THEME.text} fontSize={13}>Wall Style</Text>
                    <Container flexDirection="row" gap={6}>
                      {(["grid", "hex", "bars", "solid"] as WallStyle[]).map((style) => (
                        <Btn
                          key={style}
                          label={style.charAt(0).toUpperCase() + style.slice(1)}
                          active={config.wallStyle === style}
                          compact
                          onClick={() => onUpdate({ wallStyle: style })}
                        />
                      ))}
                    </Container>
                  </Container>

                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Wall Height"
                        valueText={`${config.wallHeight.toFixed(2)}m`}
                        onDec={() =>
                          onUpdate({ wallHeight: adj(config.wallHeight, -0.1, 0.4, 3.5) })}
                        onInc={() =>
                          onUpdate({ wallHeight: adj(config.wallHeight, 0.1, 0.4, 3.5) })}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Trigger Dist"
                        valueText={`${config.wallFadeDistance.toFixed(2)}m`}
                        onDec={() =>
                          onUpdate({
                            wallFadeDistance: adj(config.wallFadeDistance, -0.05, 0.15, 2.5),
                          })}
                        onInc={() =>
                          onUpdate({
                            wallFadeDistance: adj(config.wallFadeDistance, 0.05, 0.15, 2.5),
                          })}
                      />
                    </Container>
                  </Container>

                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <Container
                        flexDirection="row"
                        alignItems="center"
                        justifyContent="space-between"
                        paddingX={12}
                        paddingY={8}
                        borderRadius={8}
                        backgroundColor={THEME.panel}
                        backgroundOpacity={1}
                        borderWidth={1}
                        borderColor={THEME.border}
                        gap={6}
                      >
                        <Text color={THEME.text} fontSize={13}>Show</Text>
                        <Container flexDirection="row" gap={6}>
                          {(["all", "local"] as WallTriggerMode[]).map((mode) => (
                            <Btn
                              key={mode}
                              label={mode === "all" ? "All Walls" : "Local"}
                              active={config.wallTriggerMode === mode}
                              compact
                              onClick={() => onUpdate({ wallTriggerMode: mode })}
                            />
                          ))}
                        </Container>
                      </Container>
                    </Container>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label={`All Devices (${telemetry.trackedDeviceCount})`}
                        value={config.wallTrackHands}
                        onChange={(wallTrackHands) => onUpdate({ wallTrackHands })}
                      />
                    </Container>
                  </Container>

                  <StepperRow
                    label="Wall Opacity"
                    valueText={`${Math.round(config.wallOpacity * 100)}%`}
                    onDec={() =>
                      onUpdate({ wallOpacity: adj(config.wallOpacity, -0.05, 0.05, 1.0) })}
                    onInc={() =>
                      onUpdate({ wallOpacity: adj(config.wallOpacity, 0.05, 0.05, 1.0) })}
                  />

                  <ColorSwatchRow
                    label="Wall Color"
                    value={config.wallColor}
                    onChange={(wallColor) => onUpdate({ wallColor })}
                  />
                </>
              )}

              {tab === "reorient" && (
                <>
                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Look-Down Reorient"
                        hint={`Pitch: ${Math.round(telemetry.lookDownDeg)} deg down`}
                        value={config.reorientEnabled}
                        onChange={(reorientEnabled) => onUpdate({ reorientEnabled })}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Look-Up Ceiling"
                        hint={`Pitch: ${Math.round(-telemetry.lookDownDeg)} deg up`}
                        value={config.reorientLookUpEnabled}
                        onChange={(reorientLookUpEnabled) => onUpdate({ reorientLookUpEnabled })}
                      />
                    </Container>
                  </Container>

                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Reveal Whole Floor"
                        hint="Override floor effect"
                        value={config.reorientOverrideFloorEffect}
                        onChange={(reorientOverrideFloorEffect) =>
                          onUpdate({ reorientOverrideFloorEffect })}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Show Walls Down"
                        hint="Also show walls"
                        value={config.reorientShowWalls}
                        onChange={(reorientShowWalls) => onUpdate({ reorientShowWalls })}
                      />
                    </Container>
                  </Container>

                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Look-Down Angle"
                        valueText={`${Math.round(config.reorientLookDownAngleDeg)} deg`}
                        onDec={() =>
                          onUpdate({
                            reorientLookDownAngleDeg: adj(
                              config.reorientLookDownAngleDeg,
                              -3,
                              25,
                              82,
                            ),
                          })}
                        onInc={() =>
                          onUpdate({
                            reorientLookDownAngleDeg: adj(
                              config.reorientLookDownAngleDeg,
                              3,
                              25,
                              82,
                            ),
                          })}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Look-Up Angle"
                        valueText={`${Math.round(config.reorientLookUpAngleDeg)} deg`}
                        onDec={() =>
                          onUpdate({
                            reorientLookUpAngleDeg: adj(config.reorientLookUpAngleDeg, -3, 25, 82),
                          })}
                        onInc={() =>
                          onUpdate({
                            reorientLookUpAngleDeg: adj(config.reorientLookUpAngleDeg, 3, 25, 82),
                          })}
                      />
                    </Container>
                  </Container>

                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Ceiling Height"
                        valueText={`${config.reorientLookUpHeight.toFixed(2)}m`}
                        onDec={() =>
                          onUpdate({
                            reorientLookUpHeight: adj(config.reorientLookUpHeight, -0.1, 1.4, 3.8),
                          })}
                        onInc={() =>
                          onUpdate({
                            reorientLookUpHeight: adj(config.reorientLookUpHeight, 0.1, 1.4, 3.8),
                          })}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <ToggleRow
                        label="Origin on Look-Down"
                        hint="Show compass when looking down"
                        value={config.reorientShowOrigin}
                        onChange={(reorientShowOrigin) => onUpdate({ reorientShowOrigin })}
                      />
                    </Container>
                  </Container>

                  <StepperRow
                    label="Room Forward Direction"
                    hint="Arrow points this way on floor & ceiling"
                    valueText={`${Math.round(config.originForwardYawDeg)} deg`}
                    onDec={() =>
                      onUpdate({
                        originForwardYawDeg: (config.originForwardYawDeg - 15 + 360) % 360,
                      })}
                    onInc={() =>
                      onUpdate({
                        originForwardYawDeg: (config.originForwardYawDeg + 15) % 360,
                      })}
                    extra={
                      <Btn
                        label="Face Gaze"
                        compact
                        onClick={() =>
                          onUpdate({
                            originForwardYawDeg: Math.round(telemetry.headYawDeg),
                          })}
                      />
                    }
                  />

                  <Container flexDirection="row" gap={8} alignItems="center">
                    <Btn
                      label="Playspace Center"
                      active={config.originUsePlayspaceCenter}
                      compact
                      grow
                      onClick={() => onUpdate({ originUsePlayspaceCenter: true })}
                    />
                    <Btn
                      label="Set Origin to Feet"
                      active={!config.originUsePlayspaceCenter}
                      compact
                      grow
                      onClick={() =>
                        onUpdate({
                          originUsePlayspaceCenter: false,
                          originX: Math.round(telemetry.headX * 1000) / 1000,
                          originZ: Math.round(telemetry.headZ * 1000) / 1000,
                        })}
                    />
                  </Container>
                </>
              )}

              {tab === "profiles" && (
                <>
                  <Container
                    flexDirection="row"
                    alignItems="center"
                    justifyContent="space-between"
                    paddingX={12}
                    paddingY={8}
                    borderRadius={8}
                    backgroundColor={THEME.panel}
                    backgroundOpacity={1}
                    borderWidth={1}
                    borderColor={THEME.border}
                    gap={8}
                  >
                    <Text color={THEME.text} fontSize={13}>Quick Save Current</Text>
                    <Container flexDirection="row" gap={6}>
                      <Btn label="+ New" icon="save" active compact onClick={() => onSaveProfile()} />
                      <Btn label="Standing" compact onClick={() => onSaveProfile("Standing")} />
                      <Btn label="Sitting" compact onClick={() => onSaveProfile("Sitting")} />
                      <Btn label="Bed / Chill" compact onClick={() => onSaveProfile("Bed / Chill")} />
                    </Container>
                  </Container>

                  {profiles.length === 0 ? (
                    <Container
                      flexGrow={1}
                      alignItems="center"
                      justifyContent="center"
                      padding={20}
                      borderRadius={8}
                      backgroundColor={THEME.panel}
                      backgroundOpacity={1}
                      borderWidth={1}
                      borderColor={THEME.border}
                    >
                      <Text color={THEME.dim} fontSize={13}>
                        No saved profiles yet. Click a Quick Save button above to snapshot your playspace & settings.
                      </Text>
                    </Container>
                  ) : (
                    <Container flexDirection="column" gap={6} flexGrow={1}>
                      {profiles.slice(0, 6).map((prof) => {
                        const pb = polygonBounds(prof.config.points);
                        return (
                          <Container
                            key={prof.id}
                            flexDirection="row"
                            alignItems="center"
                            justifyContent="space-between"
                            paddingX={12}
                            paddingY={7}
                            borderRadius={8}
                            backgroundColor={THEME.panel}
                            backgroundOpacity={1}
                            borderWidth={1}
                            borderColor={THEME.border}
                            gap={8}
                          >
                            <Container flexDirection="column" flexGrow={1} gap={1}>
                              <Text color={THEME.text} fontSize={13}>{prof.name}</Text>
                              <Text color={THEME.dim} fontSize={11}>
                                {`${pb.width.toFixed(2)}m x ${pb.depth.toFixed(2)}m | ${prof.config.points.length} pts | ${prof.config.floorEffect} | ${prof.config.wallStyle}`}
                              </Text>
                            </Container>
                            <Container flexDirection="row" gap={6}>
                              <Btn
                                label="Load"
                                active
                                compact
                                onClick={() => onLoadProfile(prof.id, prof.name)}
                              />
                              <Btn
                                label="Update"
                                icon="save"
                                compact
                                onClick={() => onSaveProfile(prof.name, prof.id)}
                              />
                              <Btn
                                icon="delete"
                                danger
                                compact
                                onClick={() => onDeleteProfile(prof.id, prof.name)}
                              />
                            </Container>
                          </Container>
                        );
                      })}
                    </Container>
                  )}
                </>
              )}

              {tab === "playspace" && (
                <>
                  <Container
                    flexDirection="row"
                    alignItems="center"
                    justifyContent="space-between"
                    paddingX={12}
                    paddingY={10}
                    borderRadius={8}
                    backgroundColor={editMode ? THEME.warnBg : THEME.panel}
                    backgroundOpacity={1}
                    borderWidth={1.5}
                    borderColor={editMode ? THEME.warn : THEME.border}
                    gap={10}
                  >
                    <Container flexDirection="column" flexGrow={1} gap={2}>
                      <Text color={THEME.text} fontSize={14}>
                        {editMode ? "VR EDIT MODE ACTIVE" : "VR Playspace Edit Mode"}
                      </Text>
                      <Text color={THEME.dim} fontSize={11}>
                        Drag cyan orbs to move corners. Click green diamonds to insert new corners.
                      </Text>
                    </Container>
                    <Btn
                      label={editMode ? "EXIT EDIT" : "START EDIT"}
                      warn={editMode}
                      active={!editMode}
                      onClick={onToggleEditMode}
                    />
                  </Container>

                  <Container flexDirection="row" gap={8}>
                    <Btn
                      label="Import SteamVR Playspace"
                      icon="refresh"
                      grow
                      onClick={onImportSteamVr}
                    />
                    <Btn
                      label="Delete Corner"
                      icon="delete"
                      danger={selectedCorner !== null && config.points.length > 3}
                      disabled={selectedCorner === null || config.points.length <= 3}
                      onClick={onDeleteSelectedCorner}
                    />
                    <Btn
                      label="Undo"
                      icon="arrow_back"
                      disabled={!canUndo}
                      onClick={onUndo}
                    />
                  </Container>

                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Uniform Scale"
                        valueText={`${bounds.width.toFixed(1)}x${bounds.depth.toFixed(1)}`}
                        onDec={() => onScalePlayspace(0.95, 0.95)}
                        onInc={() => onScalePlayspace(1.05, 1.05)}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Rotate"
                        valueText="15 deg"
                        onDec={() => onRotatePlayspace(-15)}
                        onInc={() => onRotatePlayspace(15)}
                      />
                    </Container>
                  </Container>

                  <Container flexDirection="row" gap={8}>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Width (X)"
                        valueText={`${bounds.width.toFixed(2)}m`}
                        onDec={() =>
                          onScalePlayspace(Math.max(0.5, (bounds.width - 0.1) / bounds.width), 1)}
                        onInc={() => onScalePlayspace((bounds.width + 0.1) / bounds.width, 1)}
                      />
                    </Container>
                    <Container flexGrow={1}>
                      <StepperRow
                        label="Depth (Z)"
                        valueText={`${bounds.depth.toFixed(2)}m`}
                        onDec={() =>
                          onScalePlayspace(1, Math.max(0.5, (bounds.depth - 0.1) / bounds.depth))}
                        onInc={() => onScalePlayspace(1, (bounds.depth + 0.1) / bounds.depth)}
                      />
                    </Container>
                  </Container>

                  <Container flexDirection="row" gap={8} alignItems="center">
                    <Text color={THEME.dim} fontSize={12}>Presets:</Text>
                    <Btn label="2x2m" compact onClick={() => onSetRectPreset(2.0, 2.0)} />
                    <Btn label="2.5x2.5m" compact onClick={() => onSetRectPreset(2.5, 2.5)} />
                    <Btn label="3x3m" compact onClick={() => onSetRectPreset(3.0, 3.0)} />
                    <Container flexGrow={1} />
                    <Btn label="Reset Defaults" compact danger onClick={onResetDefaults} />
                  </Container>
                </>
              )}
            </Container>

            {/* Footer status bar */}
            <Container
              flexDirection="row"
              alignItems="center"
              justifyContent="space-between"
              paddingTop={4}
              borderTopWidth={1}
              borderColor={THEME.border}
            >
              <Text color={statusText ? THEME.accentBorder : THEME.muted} fontSize={11}>
                {statusText || "Anchored to physical tracking frame (immune to space move)"}
              </Text>
              <Text color={THEME.muted} fontSize={11}>
                {selectedCorner !== null && editMode
                  ? `Selected corner #${selectedCorner + 1}`
                  : `Head Y: ${telemetry.headY.toFixed(2)}m | ${telemetry.trackedDeviceCount} dev`}
              </Text>
            </Container>
          </Container>
        </group>
      </GrabBox>
    </group>
  );
}
