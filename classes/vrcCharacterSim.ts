/**
 * VRChat `ClientSimPlayerController` physics simulator + critically-damped 1st-order OSC observer.
 *
 * Mirrors VRChat SDK's `ClientSimPlayerController.FixedUpdate` (ground kinematic velocity from
 * stick × learned `(forwardSpeed, strafeSpeed)` in head yaw frame, ballistic takeoff + air
 * acceleration at `RATE_OF_AIR_ACCELERATION = 5.0` clamped to `[-speed, +speed]`, gravity, and
 * VRChat's smooth-turn stick curve minus signed HMD yaw rate).
 *
 * Because ground locomotion is purely kinematic (zero inertia, zero velocity estimation from
 * noisy-timestamped OSC bursts), OSC residuals are bled in as a 1st-order exponential offset
 * (`corrTauMs`) compared against the simulator's own delayed state at `t - latencyMs`. That makes
 * overshoot and spring oscillation mathematically impossible while eliminating velocity wobble
 * across OSC burst gaps.
 */

import type { Vec3, VrcOriginWorldPose } from "./vrcOriginCodec.ts";
import type { VrcJumpParams } from "./vrcJumpModel.ts";
import { DEFAULT_VRC_WALK, type VrcWalkParams } from "./vrcWorldLocomotion.ts";

/** From VRChat SDK `ClientSimPlayerController.RATE_OF_AIR_ACCELERATION`. */
const RATE_OF_AIR_ACCELERATION = 5.0;
/** Unity Input System default `StickDeadzoneProcessor.min` (rescaled to `[0, 1]`). */
const STICK_DEADZONE = 0.125;
/** VRChat smooth-turn stick horizontal deadzone (pushing right stick up/down produces ~0.15-0.28 X bleed). */
const TURN_STICK_DEADZONE = 0.35;

function normalizeAngleRad(angle: number): number {
  let a = (angle + Math.PI) % (2 * Math.PI);
  if (a <= 0) a += 2 * Math.PI;
  return a - Math.PI;
}

function angleDiffRad(to: number, from: number): number {
  return normalizeAngleRad(to - from);
}

/**
 * VRChat's smooth-turn stick response curve (measured 2026-11-27): ~0.35 deadzone and quadratic
 * ramp up to full stick.
 */
export function vrcSmoothTurnCurve(stickX: number): number {
  const mag = Math.max(0, (Math.abs(stickX) - 0.35) / 0.65);
  return Math.sign(stickX) * mag * mag;
}

export interface VrcCharacterSimOptions {
  /** Expected delay (ms) between VRChat simulation time and OSC arrival (default 15). */
  latencyMs?: number;
  /** 1st-order position correction time constant (ms, default 60). */
  posCorrectionTauMs?: number;
  /** 1st-order yaw correction time constant (ms, default 45). */
  yawCorrectionTauMs?: number;
  /** Initial smooth-turn speed at full stick (rad/s, default ~145°/s). */
  turnGainRadPerSec?: number;
}

export interface VrcCharacterSimState {
  pose: VrcOriginWorldPose;
  velocity: Vec3;
  yawRate: number;
}

export class VrcCharacterSim {
  private readonly latencyMs: number;
  private readonly posTauMs: number;
  private readonly yawTauMs: number;

  private pos: Vec3 = [0, 0, 0];
  /** Unwrapped Unity yaw (rad). */
  private yaw = 0;
  /** Remaining 1st-order OSC offset to bleed smoothly into `pos` / `yaw`. */
  private pendingPos: Vec3 = [0, 0, 0];
  private pendingYaw = 0;
  /** Slew-limited XZ correction velocity (m/s) so error corrections can never jerk or bounce. */
  private corrVelXZ: [number, number] = [0, 0];
  /** Slew-limited yaw correction rate (rad/s) during stick turns. */
  private corrYawRate = 0;

  private started = false;
  private lastT = 0;
  private grounded = true;
  private groundY = 0;
  private velAir: Vec3 = [0, 0, 0];
  private velCur: Vec3 = [0, 0, 0];
  private yawRateCur = 0;

  /** Learned per-world walk speeds (m/s). */
  walk: VrcWalkParams = { ...DEFAULT_VRC_WALK };
  onWalkLearned: ((params: VrcWalkParams) => void) | null = null;
  private walkNotifyCounter = 0;

  /** Learned smooth-turn rate at full stick (rad/s). */
  turnGain: number;
  private turnSamples = 0;

  /** Latest controller/head inputs. */
  private move: [number, number] = [0, 0];
  private turn = 0;
  private hmdYawRate = 0;
  private jumpHeld = false;
  private jumpQueued = false;
  private movePressedAt = -Infinity;
  private moveReleasedAt = -Infinity;
  private turnReleasedAt = -Infinity;
  /** Sign of the last active smooth turn (+1/-1), so post-turn overshoot settles without recoil. */
  private lastTurnDir = 0;
  /** Unit XZ direction of the last active walk, so post-stop overshoot settles gently without recoil. */
  private lastMoveDir: [number, number] = [0, 0];

  /** Wall-collision gate: stops forward sim only after sustained zero progress while holding stick. */
  private wallBlocked = false;
  /**
   * VRChat's standing stance. Crouching and prone scale every walk speed down (ClientSim: ×0.35 /
   * ×0.15; the live client measured nearer ×0.6 crouched), so the learned speeds are standing
   * speeds and are only learned while standing.
   */
  standing = true;
  private wallStallCount = 0;
  private lastOscPos: Vec3 | null = null;
  private lastOscYaw = 0;
  private lastOscT = 0;
  private lastPosOscT = 0;
  private lastYChangedAt = 0;
  private lastYawOscT = 0;
  /** In-phase avatar yaw rate from consecutive OSC yaw bursts (rad/s). */
  private oscYawRate = 0;
  /** Displacement anchor for unbiased windowed (>=150 ms) walk-speed learning. */
  private walkAnchor: { t: number; pos: Vec3; move: [number, number]; yaw: number } | null = null;
  /** Yaw anchor for unbiased windowed (>=100 ms) smooth-turn gain learning. */
  private turnAnchor: { t: number; yaw: number; turnEff: number } | null = null;

  /** Ring buffer of simulated states so incoming OSC at `t` compares against `sim(t - latency)`. */
  private history: { t: number; pos: Vec3; yaw: number }[] = [];

  constructor(options: VrcCharacterSimOptions = {}) {
    this.latencyMs = options.latencyMs ?? 15;
    this.posTauMs = options.posCorrectionTauMs ?? 240;
    this.yawTauMs = options.yawCorrectionTauMs ?? 20;
    this.turnGain = options.turnGainRadPerSec ?? Math.PI;
  }

  get isStarted(): boolean {
    return this.started;
  }

  get isGrounded(): boolean {
    return this.grounded;
  }

  reset(): void {
    this.started = false;
    this.grounded = true;
    this.pendingPos = [0, 0, 0];
    this.pendingYaw = 0;
    this.corrVelXZ = [0, 0];
    this.corrYawRate = 0;
    this.velAir = [0, 0, 0];
    this.velCur = [0, 0, 0];
    this.yawRateCur = 0;
    this.wallBlocked = false;
    this.wallStallCount = 0;
    this.lastOscPos = null;
    this.oscYawRate = 0;
    this.walkAnchor = null;
    this.history = [];
    this.jumpQueued = false;
  }

  private simAt(t: number): { pos: Vec3; yaw: number } | null {
    if (!this.history.length) return null;
    let lo = 0, hi = this.history.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.history[mid].t <= t) lo = mid;
      else hi = mid - 1;
    }
    const a = this.history[lo];
    const b = this.history[Math.min(lo + 1, this.history.length - 1)];
    if (a === b || b.t <= a.t) return a;
    const u = Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t)));
    return {
      pos: [
        a.pos[0] + (b.pos[0] - a.pos[0]) * u,
        a.pos[1] + (b.pos[1] - a.pos[1]) * u,
        a.pos[2] + (b.pos[2] - a.pos[2]) * u,
      ],
      yaw: a.yaw + (b.yaw - a.yaw) * u,
    };
  }

  private desiredMoveXZ(move: [number, number], yaw: number): [number, number] {
    const mag = Math.hypot(move[0], move[1]);
    if (mag <= STICK_DEADZONE) return [0, 0];
    // Rescale [STICK_DEADZONE, 1] -> [0, 1] matching Unity's StickDeadzoneProcessor so partial-stick
    // nudges do not overshoot VRChat's actual displacement.
    const effMag = Math.min(1, (mag - STICK_DEADZONE) / (1 - STICK_DEADZONE));
    const sx = (move[0] / mag) * effMag;
    const sy = (move[1] / mag) * effMag;
    const vFwd = sy * this.walk.forwardSpeed;
    const vRgt = sx * this.walk.strafeSpeed;
    // Unity left-handed yaw: forward = [sin(yaw), cos(yaw)], right = [cos(yaw), -sin(yaw)].
    return [
      vFwd * Math.sin(yaw) + vRgt * Math.cos(yaw),
      vFwd * Math.cos(yaw) - vRgt * Math.sin(yaw),
    ];
  }

  setInput(
    t: number,
    move: [number, number],
    turn: number,
    hmdYawRate: number,
    jump: boolean,
    jumpParams: VrcJumpParams,
    jumpEnabled: boolean,
    headWorldYaw?: number,
  ): void {
    const prevActive = Math.hypot(this.move[0], this.move[1]) > STICK_DEADZONE;
    const nextActive = Math.hypot(move[0], move[1]) > STICK_DEADZONE;
    if (nextActive && !prevActive) {
      this.movePressedAt = t;
      // If the user physically turned their head while standing still, VRChat kept the avatar root
      // planted at the old yaw until locomotion begins — seed yaw from live HMD world heading so
      // the first steps walk in the look direction instead of along the stale planted root.
      if (
        headWorldYaw != null && Number.isFinite(headWorldYaw) &&
        Math.abs(angleDiffRad(headWorldYaw, this.yaw)) > (5 * Math.PI) / 180
      ) {
        this.yaw += angleDiffRad(headWorldYaw, this.yaw);
        this.pendingYaw = 0;
        this.corrYawRate = 0;
      }
    }
    if (prevActive && !nextActive) {
      this.moveReleasedAt = t;
      const vSpd = Math.hypot(this.velCur[0], this.velCur[2]);
      if (vSpd > 0.2) this.lastMoveDir = [this.velCur[0] / vSpd, this.velCur[2] / vSpd];
      // On grounded stop (not a jump takeoff), drop stale pre-stop XZ residual so a delayed
      // pre-stop OSC burst cannot pull backwards right before the final post-stop OSC arrives.
      if (this.grounded && !jump) {
        this.pendingPos[0] = 0;
        this.pendingPos[2] = 0;
        this.corrVelXZ = [0, 0];
      }
    }
    if (
      Math.hypot(move[0] - this.move[0], move[1] - this.move[1]) > 0.12 ||
      (!prevActive && nextActive)
    ) {
      this.wallBlocked = false;
      this.wallStallCount = 0;
    }
    const prevTurn = Math.abs(this.turn) > TURN_STICK_DEADZONE;
    const nextTurn = Math.abs(turn) > TURN_STICK_DEADZONE;
    if (nextTurn) this.lastTurnDir = Math.sign(turn);
    if (prevTurn && !nextTurn) {
      this.turnReleasedAt = t;
      this.turnAnchor = null;
      // Drop stale pre-stop yaw rate/residual so a delayed OSC burst cannot coast past stop.
      this.oscYawRate = 0;
      this.pendingYaw = 0;
      this.corrYawRate = 0;
    }
    this.move = [move[0], move[1]];
    this.turn = turn;
    this.hmdYawRate = hmdYawRate;
    if (jump && !this.jumpHeld && this.grounded && jumpEnabled && jumpParams.launchSpeed > 0.5) {
      this.jumpQueued = true;
    }
    this.jumpHeld = jump;
    this.stepTo(t, jumpParams);
  }

  stepTo(t: number, jumpParams?: VrcJumpParams): void {
    if (!this.started || t <= this.lastT) return;
    const dtMs = t - this.lastT;
    const dt = Math.min(0.05, dtMs / 1000);
    this.lastT = t;

    const launchSpeed = jumpParams?.launchSpeed ?? 2.9;
    const gravity = jumpParams?.gravity ?? 9.6;

    // 1. Yaw simulation:
    // VRChat's avatar yaw leads unpredicted OpenVR HMD yaw by ~45-50 ms (SteamVR display
    // prediction), so integrating lagged `-hmdYawRate` fights head-shake reversals. Use the
    // in-phase OSC yaw rate when the turn stick is idle, and add smooth-turn stick rate when held.
    const turnEff = Math.abs(this.turn) > TURN_STICK_DEADZONE ? vrcSmoothTurnCurve(this.turn) : 0;
    const inTurnReleaseTail = turnEff === 0 && t - this.turnReleasedAt < 220;
    const yawAge = t - this.lastYawOscT;
    const effOscYawRate = yawAge < 40
      ? this.oscYawRate
      : this.oscYawRate * Math.exp(-(yawAge - 40) / 40);
    // During the post-turn release tail, the solver still has stickTurning=true and computes
    // playspaceYaw = yaw + hmdYaw, so integrate -hmdYawRate to cancel physical head turns 1:1.
    this.yawRateCur = turnEff !== 0
      ? this.turnGain * turnEff - this.hmdYawRate
      : inTurnReleaseTail
      ? -this.hmdYawRate
      : effOscYawRate;
    this.yaw += this.yawRateCur * dt;

    // 2. Wall-silence check: holding stick for >350 ms with zero OSC position updates -> blocked.
    // Normal VRChat OSC burst gaps can reach ~220 ms while running, so keep the threshold above that.
    const moveActive = Math.hypot(this.move[0], this.move[1]) > STICK_DEADZONE;
    if (
      this.grounded && moveActive &&
      t - this.movePressedAt >= 350 && t - this.lastPosOscT >= 350
    ) {
      this.wallBlocked = true;
    }

    // 3. Exact ClientSimPlayerController FixedUpdate physics.
    // VRChat steers along the live head heading (~15 ms ahead of OSC avatar yaw).
    const headingYaw = this.yaw + effOscYawRate * 0.015;
    const [desX, desZ] = this.wallBlocked ? [0, 0] : this.desiredMoveXZ(this.move, headingYaw);
    if (this.grounded) {
      if (this.jumpQueued) {
        this.grounded = false;
        this.groundY = this.pos[1];
        const takeoffX = desX !== 0 || desZ !== 0 ? desX : this.velCur[0];
        const takeoffZ = desX !== 0 || desZ !== 0 ? desZ : this.velCur[2];
        this.velAir = [takeoffX, launchSpeed, takeoffZ];
        this.jumpQueued = false;
        this.velCur = [...this.velAir];
      } else {
        this.velCur = [desX, 0, desZ];
      }
    } else {
      // Air control: RATE_OF_AIR_ACCELERATION = 5.0 clamped to [-strafe, +strafe] / [-run, +run].
      const sinY = Math.sin(this.yaw), cosY = Math.cos(this.yaw);
      let locX = this.velAir[0] * cosY - this.velAir[2] * sinY;
      let locZ = this.velAir[0] * sinY + this.velAir[2] * cosY;
      locX = Math.max(-this.walk.strafeSpeed, Math.min(this.walk.strafeSpeed, locX));
      locZ = Math.max(-this.walk.forwardSpeed, Math.min(this.walk.forwardSpeed, locZ));
      const mag = Math.hypot(this.move[0], this.move[1]);
      const sx = mag > STICK_DEADZONE ? (mag > 1 ? this.move[0] / mag : this.move[0]) : 0;
      const sy = mag > STICK_DEADZONE ? (mag > 1 ? this.move[1] / mag : this.move[1]) : 0;
      const acX = Math.max(
        -this.walk.strafeSpeed - locX,
        Math.min(
          this.walk.strafeSpeed - locX,
          dt * RATE_OF_AIR_ACCELERATION * sx * this.walk.strafeSpeed,
        ),
      );
      const acZ = Math.max(
        -this.walk.forwardSpeed - locZ,
        Math.min(
          this.walk.forwardSpeed - locZ,
          dt * RATE_OF_AIR_ACCELERATION * sy * this.walk.forwardSpeed,
        ),
      );
      this.velAir[0] += acZ * sinY + acX * cosY;
      this.velAir[2] += acZ * cosY - acX * sinY;
      this.velAir[1] -= gravity * dt;
      this.velCur = [...this.velAir];
    }

    // 4. Bleed 1st-order OSC offset smoothly into pos & yaw with physically-plausible rate caps
    // and low-passed correction velocity so error corrections can never jerk, snap, or oscillate
    // faster than human/VRChat motion.
    const stopped = this.grounded && (!moveActive || this.wallBlocked);
    const isStopRecoil = stopped &&
      (this.pendingPos[0] * this.lastMoveDir[0] + this.pendingPos[2] * this.lastMoveDir[1]) <
        -0.005;
    const stopTau = isStopRecoil ? 160 : 75;
    const alongTauSec = (stopped ? Math.min(this.posTauMs, stopTau) : this.posTauMs) / 1000;
    const perpTauSec = (stopped ? Math.min(this.posTauMs, stopTau) : 55) / 1000;
    const yTau = this.grounded ? 35 : Math.min(this.posTauMs, 80);
    const yawTauSec = this.yawTauMs / 1000;

    const vSpd = Math.hypot(this.velCur[0], this.velCur[2]);
    const remXZ = Math.hypot(this.pendingPos[0], this.pendingPos[2]);
    let targetCvx: number, targetCvz: number;
    if (!stopped && vSpd > 0.3) {
      const ux = this.velCur[0] / vSpd, uz = this.velCur[2] / vSpd;
      const pAlong = this.pendingPos[0] * ux + this.pendingPos[2] * uz;
      const pPerp = -this.pendingPos[0] * uz + this.pendingPos[2] * ux;
      const vAlong = Math.max(-0.6, Math.min(0.6, pAlong / alongTauSec));
      const vPerp = Math.max(-0.65, Math.min(0.65, pPerp / perpTauSec));
      targetCvx = vAlong * ux - vPerp * uz;
      targetCvz = vAlong * uz + vPerp * ux;
    } else {
      // Cap small stop/nudge corrections gently so bounces are impossible; allow faster recovery
      // for large wall collisions / desyncs (> 15 cm).
      const maxStopSpd = this.wallBlocked ? 4.0 : remXZ > 0.15 ? 1.5 : (isStopRecoil ? 0.18 : 0.45);
      const rawVx = this.pendingPos[0] / alongTauSec;
      const rawVz = this.pendingPos[2] / alongTauSec;
      const rawSpd = Math.hypot(rawVx, rawVz);
      const scale = rawSpd > maxStopSpd ? maxStopSpd / rawSpd : 1;
      targetCvx = rawVx * scale;
      targetCvz = rawVz * scale;
    }
    // Smooth the correction velocity itself (35 ms tau) so rapid sign flips / bounces are impossible.
    const aCorr = 1 - Math.exp(-dtMs / 35);
    this.corrVelXZ[0] += (targetCvx - this.corrVelXZ[0]) * aCorr;
    this.corrVelXZ[1] += (targetCvz - this.corrVelXZ[1]) * aCorr;
    // Never overshoot past the remaining pendingPos on either axis.
    const clampStep = (step: number, rem: number) =>
      rem >= 0 ? Math.max(0, Math.min(rem, step)) : Math.min(0, Math.max(rem, step));
    const dxC = clampStep(this.corrVelXZ[0] * dt, this.pendingPos[0]);
    const dzC = clampStep(this.corrVelXZ[1] * dt, this.pendingPos[2]);
    const dyC = this.pendingPos[1] * (1 - Math.exp(-dtMs / yTau));

    // Cap yaw correction rate so rotation never twists backwards faster than physically plausible:
    // active turns can shed gain mismatch smoothly (120°/s, never reversing turn direction),
    // post-release forward catch-up settles at up to 90°/s before solver re-lock, and backward
    // recoil stays gentle (25°/s).
    const isYawStopRecoil = turnEff === 0 && this.lastTurnDir !== 0 &&
      this.pendingYaw * this.lastTurnDir < -0.002;
    const maxYawCorrRate = turnEff !== 0
      ? (120 * Math.PI) / 180
      : isYawStopRecoil
      ? (25 * Math.PI) / 180
      : (90 * Math.PI) / 180;
    const yawCorrTauSec = isYawStopRecoil ? 0.12 : yawTauSec;
    let targetYawRate = Math.max(
      -maxYawCorrRate,
      Math.min(maxYawCorrRate, this.pendingYaw / yawCorrTauSec),
    );
    // While actively holding the turn stick, never let error correction reverse the turn direction.
    if (turnEff !== 0 && (this.turnGain * turnEff + targetYawRate) * turnEff < 0) {
      targetYawRate = -this.turnGain * turnEff;
    }
    this.corrYawRate += (targetYawRate - this.corrYawRate) * aCorr;
    const dyawC = clampStep(this.corrYawRate * dt, this.pendingYaw);

    this.pendingPos[0] -= dxC;
    this.pendingPos[1] -= dyC;
    this.pendingPos[2] -= dzC;
    this.pendingYaw -= dyawC;

    this.pos[0] += this.velCur[0] * dt + dxC;
    this.pos[1] += this.velCur[1] * dt + dyC;
    this.pos[2] += this.velCur[2] * dt + dzC;
    this.yaw += dyawC;

    if (!this.grounded && this.velAir[1] < 0 && this.pos[1] <= this.groundY) {
      this.pos[1] = this.groundY;
      this.velAir = [0, 0, 0];
      this.grounded = true;
    } else if (
      !this.grounded && this.velAir[1] < -0.2 && this.lastOscPos != null &&
      t - this.lastYChangedAt > 50 && this.pos[1] < this.lastOscPos[1] - 0.03
    ) {
      // Landed on a higher ledge (OSC Y stopped changing while sim kept falling).
      this.landAt(this.lastOscPos[1]);
    }

    // Shift history by applied offset so delayed-state comparisons never double-count corrections.
    for (const h of this.history) {
      h.pos[0] += dxC;
      h.pos[1] += dyC;
      h.pos[2] += dzC;
      h.yaw += dyawC;
    }
    this.history.push({ t, pos: [...this.pos], yaw: this.yaw });
    if (this.history.length > 60) this.history.shift();
  }

  /** Force grounded at `y` (called when `VrcJumpModel` reports `"landed"`). */
  landAt(y: number): void {
    this.grounded = true;
    this.groundY = y;
    this.velAir = [0, 0, 0];
    this.pos[1] = y;
    this.pendingPos[1] = 0;
  }

  measure(t: number, pose: VrcOriginWorldPose, jumpParams?: VrcJumpParams): void {
    if (!this.started) {
      this.pos = [...pose.position];
      this.yaw = pose.yawRad;
      this.groundY = pose.position[1];
      this.lastT = t;
      this.started = true;
      this.lastOscPos = [...pose.position];
      this.lastOscYaw = pose.yawRad;
      this.lastOscT = t;
      this.lastPosOscT = t;
      this.lastYChangedAt = t;
      this.lastYawOscT = t;
      this.oscYawRate = 0;
      this.walkAnchor = null;
      this.turnAnchor = null;
      this.history = [{ t, pos: [...this.pos], yaw: this.yaw }];
      return;
    }
    this.stepTo(t, jumpParams);

    const posChanged = !this.lastOscPos ||
      pose.position[0] !== this.lastOscPos[0] ||
      pose.position[1] !== this.lastOscPos[1] ||
      pose.position[2] !== this.lastOscPos[2];
    const yawChanged = pose.yawRad !== this.lastOscYaw;

    if (this.lastOscPos && t > this.lastOscT && t - this.lastOscT < 150) {
      const dt = (t - this.lastOscT) / 1000;
      if (posChanged) {
        const mvx = (pose.position[0] - this.lastOscPos[0]) / dt;
        const mvy = (pose.position[1] - this.lastOscPos[1]) / dt;
        const mvz = (pose.position[2] - this.lastOscPos[2]) / dt;
        const mSpdXZ = Math.hypot(mvx, mvz);
        const [desX, desZ] = this.desiredMoveXZ(this.move, pose.yawRad);
        const desSpd = Math.hypot(desX, desZ);

        // Wall-collision detection (require 3 consecutive stalled bursts so a single slow OSC
        // burst never slams the brakes).
        if (this.grounded && desSpd > 0.6) {
          if (
            t - this.movePressedAt >= 100 && (mSpdXZ < 0.25 * desSpd || mvx * desX + mvz * desZ < 0)
          ) {
            if (++this.wallStallCount >= 3) this.wallBlocked = true;
          } else if (mSpdXZ > 0.35 * desSpd) {
            this.wallStallCount = 0;
            this.wallBlocked = false;
          }
        }
        // Detect landing on a higher/lower surface.
        if (
          !this.grounded && Math.abs(mvy) < 0.15 &&
          (pose.position[1] <= this.groundY + 0.04 ||
            (this.velAir[1] < -0.2 && t - this.lastYChangedAt > 60))
        ) {
          this.landAt(pose.position[1]);
        }
      }
    }

    // Windowed (>=100 ms) smooth-turn gain learning so interleaved Pos/HeadFwd arrival gaps
    // cannot divide a multi-frame yaw step by a tiny Pos-to-Yaw dt and inflate turnGain.
    if (yawChanged && Math.abs(this.turn) > TURN_STICK_DEADZONE) {
      const turnEff = vrcSmoothTurnCurve(this.turn);
      if (Math.abs(turnEff) > 0.35) {
        if (
          !this.turnAnchor ||
          Math.sign(turnEff) !== Math.sign(this.turnAnchor.turnEff) ||
          Math.abs(turnEff - this.turnAnchor.turnEff) > 0.15
        ) {
          this.turnAnchor = { t, yaw: pose.yawRad, turnEff };
        } else if (t - this.turnAnchor.t >= 100) {
          const dtT = (t - this.turnAnchor.t) / 1000;
          const avRate = angleDiffRad(pose.yawRad, this.turnAnchor.yaw) / dtT;
          const playRate = avRate + this.hmdYawRate;
          const est = playRate / turnEff;
          if (est > 0.5 && est < 8) {
            const alpha = 1 / Math.min(8, ++this.turnSamples + 2);
            this.turnGain += (est - this.turnGain) * alpha;
          }
          this.turnAnchor = { t, yaw: pose.yawRad, turnEff };
        }
      } else {
        this.turnAnchor = null;
      }
    } else if (Math.abs(this.turn) <= TURN_STICK_DEADZONE) {
      this.turnAnchor = null;
    }

    // Windowed (>=150 ms) walk-speed learning so single-burst arrival-time jitter cannot bias
    // forwardSpeed/strafeSpeed upward via E[1/dt] > 1/E[dt].
    if (posChanged && this.grounded && !this.wallBlocked && this.standing) {
      const [sx, sy] = this.move;
      const pureFwd = Math.abs(sy) > 0.7 && Math.abs(sx) < 0.25;
      const pureStr = Math.abs(sx) > 0.7 && Math.abs(sy) < 0.25;
      if (pureFwd || pureStr) {
        if (
          !this.walkAnchor ||
          Math.hypot(sx - this.walkAnchor.move[0], sy - this.walkAnchor.move[1]) > 0.1 ||
          Math.abs(angleDiffRad(pose.yawRad, this.walkAnchor.yaw)) > 0.2
        ) {
          this.walkAnchor = { t, pos: [...pose.position], move: [sx, sy], yaw: pose.yawRad };
        } else if (t - this.walkAnchor.t >= 100) {
          const dtW = (t - this.walkAnchor.t) / 1000;
          const vx = (pose.position[0] - this.walkAnchor.pos[0]) / dtW;
          const vz = (pose.position[2] - this.walkAnchor.pos[2]) / dtW;
          const midYaw = this.walkAnchor.yaw + angleDiffRad(pose.yawRad, this.walkAnchor.yaw) * 0.5;
          const vFwd = vx * Math.sin(midYaw) + vz * Math.cos(midYaw);
          const vRgt = vx * Math.cos(midYaw) - vz * Math.sin(midYaw);
          const alpha = 1 / Math.min(24, this.walk.samples + 3);
          let updated = false;
          if (pureFwd && vFwd * sy > 0.5) {
            const est = Math.min(15, Math.max(0.5, vFwd / sy));
            this.walk = {
              ...this.walk,
              forwardSpeed: this.walk.forwardSpeed + (est - this.walk.forwardSpeed) * alpha,
              samples: this.walk.samples + 1,
            };
            updated = true;
          } else if (pureStr && vRgt * sx > 0.3) {
            const est = Math.min(15, Math.max(0.5, vRgt / sx));
            this.walk = {
              ...this.walk,
              strafeSpeed: this.walk.strafeSpeed + (est - this.walk.strafeSpeed) * alpha,
              samples: this.walk.samples + 1,
            };
            updated = true;
          }
          if (updated && ++this.walkNotifyCounter >= 5) {
            this.walkNotifyCounter = 0;
            this.onWalkLearned?.(this.walk);
          }
          this.walkAnchor = { t, pos: [...pose.position], move: [sx, sy], yaw: pose.yawRad };
        }
      } else {
        this.walkAnchor = null;
      }
    } else if (!this.grounded || this.wallBlocked || !this.standing) {
      this.walkAnchor = null;
    }

    if (posChanged) {
      if (!this.lastOscPos || Math.abs(pose.position[1] - this.lastOscPos[1]) > 0.005) {
        this.lastYChangedAt = t;
      }
      this.lastOscPos = [...pose.position];
      this.lastPosOscT = t;
    }
    if (yawChanged) {
      const stickTurning = Math.abs(this.turn) > TURN_STICK_DEADZONE ||
        t - this.turnReleasedAt < 220;
      if (stickTurning) {
        // oscYawRate is only for HMD head-turn extrapolation when the turn stick is idle;
        // never let stick-turn OSC bursts coast yaw past stick release.
        this.oscYawRate = 0;
      } else {
        const dtY = (t - this.lastYawOscT) / 1000;
        if (dtY > 0.008 && dtY < 0.12) {
          const instRate = angleDiffRad(pose.yawRad, this.lastOscYaw) / dtY;
          if (Math.abs(instRate) < 12) {
            this.oscYawRate += (instRate - this.oscYawRate) * 0.6;
          }
        }
      }
      this.lastOscYaw = pose.yawRad;
      this.lastYawOscT = t;
    }
    this.lastOscT = t;

    // 1st-order delayed-state observer update.
    const ref = this.simAt(t - this.latencyMs) ?? { pos: this.pos, yaw: this.yaw };
    if (posChanged) {
      const rx = pose.position[0] - ref.pos[0];
      const ry = pose.position[1] - ref.pos[1];
      const rz = pose.position[2] - ref.pos[2];
      const dist = Math.hypot(rx, ry, rz);
      if (dist > 1.0) {
        // Teleport: snap cleanly.
        this.pos = [...pose.position];
        this.pendingPos = [0, 0, 0];
        this.corrVelXZ = [0, 0];
        this.velAir = [0, 0, 0];
        this.grounded = true;
        this.groundY = pose.position[1];
        this.history = [{ t, pos: [...this.pos], yaw: this.yaw }];
      } else {
        // Low-pass `along` residual (arrival-time jitter is parallel to velocity) while keeping
        // `perp` (head-turn curves) and `Y` responsive.
        const moveActive = Math.hypot(this.move[0], this.move[1]) > STICK_DEADZONE;
        const vSpd = Math.hypot(this.velCur[0], this.velCur[2]);
        if (moveActive && !this.wallBlocked && dist < 0.25 && vSpd > 0.3) {
          const ux = this.velCur[0] / vSpd, uz = this.velCur[2] / vSpd;
          const rAlong = rx * ux + rz * uz;
          const rPerp = -rx * uz + rz * ux;
          const pAlong = this.pendingPos[0] * ux + this.pendingPos[2] * uz;
          const pPerp = -this.pendingPos[0] * uz + this.pendingPos[2] * ux;
          const nAlong = pAlong + (rAlong - pAlong) * 0.2;
          const nPerp = pPerp + (rPerp - pPerp) * 0.7;
          this.pendingPos[0] = nAlong * ux - nPerp * uz;
          this.pendingPos[2] = nAlong * uz + nPerp * ux;
        } else {
          this.pendingPos[0] += (rx - this.pendingPos[0]) * 0.65;
          this.pendingPos[2] += (rz - this.pendingPos[2]) * 0.65;
        }
        this.pendingPos[1] += (ry - this.pendingPos[1]) * 0.85;
      }
    }
    if (yawChanged) {
      const stickTurning = Math.abs(this.turn) > TURN_STICK_DEADZONE ||
        t - this.turnReleasedAt < 220;
      // OSC HeadFwd/Fwd trails VRChat smooth turns by ~60 ms; compare against simAt(t - 60 ms)
      // during stick turns (and their release tail) so lagged bursts do not yank yaw backwards
      // mid-turn and leave a ~15-20° undershoot jump when the final post-release burst arrives.
      const yawRef = stickTurning ? (this.simAt(t - 60) ?? ref) : { yaw: this.yaw };
      const ryaw = angleDiffRad(pose.yawRad, yawRef.yaw);
      if (stickTurning) {
        // During stick turns (and the brief release tail), bleed yaw residuals smoothly so OSC
        // bursts never snap or pull the overlay backwards on release.
        if (Math.abs(ryaw) > (25 * Math.PI) / 180) {
          this.yaw = this.yaw + ryaw;
          this.pendingYaw = 0;
          for (const h of this.history) h.yaw = this.yaw;
        } else {
          this.pendingYaw += (ryaw - this.pendingYaw) * 0.5;
        }
      } else {
        // Head turns have ~0 ms lag in OSC avatar yaw; snap directly so walk heading stays locked.
        this.yaw = this.yaw + ryaw;
        this.pendingYaw = 0;
        for (const h of this.history) h.yaw = this.yaw;
      }
    }
  }

  evaluate(
    t: number,
    source: VrcOriginWorldPose["source"],
    jumpParams?: VrcJumpParams,
  ): VrcCharacterSimState {
    this.stepTo(t, jumpParams);
    const yTauSec = (this.grounded ? 35 : Math.min(this.posTauMs, 80)) / 1000;
    const bvx = Math.abs(this.pendingPos[0]) > 1e-4 ? this.corrVelXZ[0] : 0;
    const bvz = Math.abs(this.pendingPos[2]) > 1e-4 ? this.corrVelXZ[1] : 0;
    const byaw = Math.abs(this.pendingYaw) > 1e-5 ? this.corrYawRate : 0;
    return {
      pose: {
        source,
        position: [this.pos[0], this.pos[1], this.pos[2]],
        yawRad: normalizeAngleRad(this.yaw),
      },
      // Include the exact slew-limited observer bleed rate so webxr's 90 Hz extrapolation matches
      // `pos`'s trajectory without a 60 Hz sawtooth between ORIGINUPDATE polls.
      velocity: [
        this.velCur[0] + bvx,
        this.velCur[1] + this.pendingPos[1] / yTauSec,
        this.velCur[2] + bvz,
      ],
      yawRate: this.yawRateCur + byaw,
    };
  }
}
