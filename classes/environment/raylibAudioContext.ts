import raylib from "../../submodules/raylib_ts_bindings_deno/raylib_bindings.ts";
import { getRaylibLibraryPath } from "../nativeLibraryPaths.ts";
import { recordSound } from "./audioRecording.ts";

/**
 * Narrow Web-Audio-shaped API for Three.js. This is intentionally not a browser
 * polyfill: it models the nodes Three's Audio / PositionalAudio create and lets
 * the native backend consume their final parameters.
 */
export class RaylibAudioParam {
  constructor(public value: number) {}
  setValueAtTime(value: number, _time: number) {
    this.value = value;
    return this;
  }
  setTargetAtTime(value: number, _time: number, _constant: number) {
    this.value = value;
    return this;
  }
  linearRampToValueAtTime(value: number, _time: number) {
    this.value = value;
    return this;
  }
}

export class RaylibAudioNode {
  readonly outputs = new Set<RaylibAudioNode>();
  connect<T extends RaylibAudioNode>(destination: T): T {
    this.outputs.add(destination);
    return destination;
  }
  disconnect(destination?: RaylibAudioNode) {
    if (destination) this.outputs.delete(destination);
    else this.outputs.clear();
  }
}

export class RaylibGainNode extends RaylibAudioNode {
  readonly gain = new RaylibAudioParam(1);
}

export class RaylibPannerNode extends RaylibAudioNode {
  readonly positionX = new RaylibAudioParam(0);
  readonly positionY = new RaylibAudioParam(0);
  readonly positionZ = new RaylibAudioParam(0);
  readonly orientationX = new RaylibAudioParam(0);
  readonly orientationY = new RaylibAudioParam(0);
  readonly orientationZ = new RaylibAudioParam(1);
  panningModel: "equalpower" | "HRTF" = "HRTF";
  distanceModel: "linear" | "inverse" | "exponential" = "inverse";
  refDistance = 1;
  maxDistance = 10_000;
  rolloffFactor = 1;
  coneInnerAngle = 360;
  coneOuterAngle = 360;
  coneOuterGain = 0;
}

export class RaylibListener {
  readonly positionX = new RaylibAudioParam(0);
  readonly positionY = new RaylibAudioParam(0);
  readonly positionZ = new RaylibAudioParam(0);
  readonly forwardX = new RaylibAudioParam(0);
  readonly forwardY = new RaylibAudioParam(0);
  readonly forwardZ = new RaylibAudioParam(-1);
  readonly upX = new RaylibAudioParam(0);
  readonly upY = new RaylibAudioParam(1);
  readonly upZ = new RaylibAudioParam(0);
}

/** A procedural cue for the initial prototype; decoded WAV/OGG data comes next. */
export type RaylibAudioBuffer = { readonly cue: string; readonly duration: number };

export class RaylibBufferSourceNode extends RaylibAudioNode {
  buffer: RaylibAudioBuffer | null = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  onended: (() => void) | null = null;
  readonly detune = new RaylibAudioParam(0);
  readonly playbackRate = new RaylibAudioParam(1);
  private stopped = false;
  private generation = 0;

  constructor(private readonly context: RaylibAudioContext) {
    super();
  }

  start(_when = 0, _offset = 0, _duration?: number) {
    // THREE.Audio calls `start()` immediately before it connects the source to
    // its panner/gain graph. Defer one microtask so the native bridge observes
    // that completed graph, matching browser scheduling semantics.
    this.stopped = false;
    this.generation++;
    if (this.buffer) {
      queueMicrotask(() => {
        if (!this.stopped) this.context.play(this);
      });
    }
  }

  stop(_when = 0) {
    this.stopped = true;
    this.context.stop(this);
    this.onended?.();
  }

  getGeneration(): number {
    return this.generation;
  }
}

export type RaylibPlayback = {
  cue: string;
  gain: number;
  pan: number;
  distance: number;
  playbackRate: number;
};

/**
 * The injectable object passed to `THREE.AudioContext.setContext(...)`.
 * `onPlayback` is the native raylib bridge: it will own sound aliases, loading,
 * and actual `PlaySound` calls, while Three maintains listener/source transforms.
 */
export class RaylibAudioContext {
  readonly destination = new RaylibAudioNode();
  readonly listener = new RaylibListener();
  readonly startedAt = performance.now();
  onPlayback: ((playback: RaylibPlayback) => (() => void) | void) | null = null;
  private readonly nativeStops = new Map<
    RaylibBufferSourceNode,
    { generation: number; stop: () => void }
  >();

  get currentTime(): number {
    return (performance.now() - this.startedAt) / 1000;
  }
  createGain(): RaylibGainNode {
    return new RaylibGainNode();
  }
  createPanner(): RaylibPannerNode {
    return new RaylibPannerNode();
  }
  createBufferSource(): RaylibBufferSourceNode {
    return new RaylibBufferSourceNode(this);
  }
  createClickBuffer(cue = "key", duration = cueDurationMs(cue) / 1000): RaylibAudioBuffer {
    return { cue, duration };
  }

  /** AudioLoader will use this once WAV parsing is added; reject unsupported data explicitly for now. */
  decodeAudioData(
    _data: ArrayBuffer,
    _success?: (buffer: RaylibAudioBuffer) => void,
  ): Promise<RaylibAudioBuffer> {
    return Promise.reject(
      new Error(
        "RaylibAudioContext prototype only supports createClickBuffer(); WAV decoding is not wired yet.",
      ),
    );
  }

  play(source: RaylibBufferSourceNode): void {
    const generation = source.getGeneration();
    const panner = findOutput<RaylibPannerNode>(source, RaylibPannerNode);
    const gain = findOutput<RaylibGainNode>(panner ?? source, RaylibGainNode);
    const dx = (panner?.positionX.value ?? 0) - this.listener.positionX.value;
    const dy = (panner?.positionY.value ?? 0) - this.listener.positionY.value;
    const dz = (panner?.positionZ.value ?? 0) - this.listener.positionZ.value;
    const distance = Math.hypot(dx, dy, dz);
    const rightX = this.listener.forwardY.value * this.listener.upZ.value -
      this.listener.forwardZ.value * this.listener.upY.value;
    const rightY = this.listener.forwardZ.value * this.listener.upX.value -
      this.listener.forwardX.value * this.listener.upZ.value;
    const rightZ = this.listener.forwardX.value * this.listener.upY.value -
      this.listener.forwardY.value * this.listener.upX.value;
    const lateral = dx * rightX + dy * rightY + dz * rightZ;
    const pan = Math.max(0, Math.min(1, 0.5 + 0.46 * lateral / Math.max(distance, 0.15)));
    const ref = panner?.refDistance ?? 1;
    const rolloff = panner?.rolloffFactor ?? 1;
    const attenuation = 1 / (1 + Math.max(0, distance - ref) * rolloff);
    const playback: RaylibPlayback = {
      cue: source.buffer!.cue,
      gain: (gain?.gain.value ?? 1) * attenuation,
      pan,
      distance,
      playbackRate: source.playbackRate.value * 2 ** (source.detune.value / 1200),
    };
    const recordStop = recordSound(() => ({
      samples: cueSamples(playback.cue),
      volume: nativeVolume(playback),
      pan,
      rate: nativePitch(playback),
    }));
    const nativeStop = this.onPlayback?.(playback);
    this.nativeStops.set(source, {
      generation,
      stop: () => {
        recordStop();
        nativeStop?.();
      },
    });
    if (!source.loop) {
      setTimeout(() => {
        if (source.getGeneration() !== generation) return;
        this.nativeStops.delete(source);
        source.onended?.();
      }, source.buffer!.duration * 1000);
    }
  }

  stop(source: RaylibBufferSourceNode): void {
    this.nativeStops.get(source)?.stop();
    this.nativeStops.delete(source);
  }
}

const nativeVolume = ({ gain }: RaylibPlayback) => Math.max(0, Math.min(1, gain * 0.55));
const nativePitch = ({ playbackRate }: RaylibPlayback) => Math.max(0.25, Math.min(4, playbackRate));

/** Backends with an open device, so a worker shutdown can close them; see {@link closeRaylibAudio}. */
const liveBackends = new Set<RaylibAudioBackend>();

/**
 * Close every audio device before the worker goes away. Miniaudio's device thread keeps calling
 * into raylib until the device is closed, and React does not unmount the scene when the worker is
 * torn down, so a reload unloaded raylib under that thread and segfaulted the whole process.
 */
export function closeRaylibAudio(): void {
  for (const backend of [...liveBackends]) backend.dispose();
}

/**
 * Whether sounds reach the speakers. Not from a windowless `--novr` server: that is a test, and its
 * notices sounded like the user's own PetPlay. A recording has them either way (`recordSound`).
 * `PETPLAY_SOUND=1` or `0` decides regardless.
 */
export function soundAudible(
  args: readonly string[] = Deno.args,
  env: string | undefined = Deno.env.get("PETPLAY_SOUND"),
): boolean {
  if (env === "0" || env === "1") return env === "1";
  return !args.includes("--novr") || args.includes("--desktop");
}

/** Native raylib endpoint for a [RaylibAudioContext]. One instance owns the device and voice pools. */
export class RaylibAudioBackend {
  private readonly pools = new Map<
    string,
    { source: raylib.Sound; aliases: raylib.Sound[]; cursor: number }
  >();
  private ownsDevice = false;
  private ready = false;
  private context: RaylibAudioContext | null = null;

  initialize(context: RaylibAudioContext): void {
    // Never unloaded here: the renderer and other wrappers share the library, and the
    // worker's JS can keep calling into it after the scene unmounts. Deno releases it
    // with the worker (see `WebXROverlayRaylib.cleanup`).
    try {
      if (!raylib.isRaylibLoaded()) raylib.loadRaylib(getDefaultRaylibPath());
      if (!raylib.IsAudioDeviceReady()) {
        raylib.InitAudioDevice();
        this.ownsDevice = Boolean(raylib.IsAudioDeviceReady());
      }
      this.ready = Boolean(raylib.IsAudioDeviceReady());
      if (!this.ready) this.fail("no audio device available");
      else if (!soundAudible()) raylib.SetMasterVolume(0);
    } catch (error) {
      this.fail(error);
    }
    context.onPlayback = (playback) => this.play(playback);
    this.context = context;
    liveBackends.add(this);
  }

  dispose(context: RaylibAudioContext | null = this.context): void {
    liveBackends.delete(this);
    if (context) context.onPlayback = null;
    this.context = null;
    // Stop callbacks can outlive the scene. Never let them touch unloaded sound buffers.
    this.ready = false;
    for (const { source, aliases } of this.pools.values()) {
      for (const alias of aliases) {
        try {
          raylib.H.UnloadSoundAlias(alias);
        } catch (error) {
          this.fail(error);
        }
      }
      try {
        raylib.H.UnloadSound(source);
      } catch (error) {
        this.fail(error);
      }
    }
    this.pools.clear();
    try {
      if (this.ownsDevice && raylib.IsAudioDeviceReady()) raylib.CloseAudioDevice();
    } catch (error) {
      this.fail(error);
    }
    this.ownsDevice = false;
  }

  private play(playback: RaylibPlayback): () => void {
    if (!this.ready) return () => {};
    try {
      if (!raylib.IsAudioDeviceReady()) throw new Error("audio device became unavailable");
      const pool = this.getPool(playback.cue);
      const voices = [pool.source, ...pool.aliases];
      const voice = voices[pool.cursor++ % voices.length]!;
      // Raylib's pan channel order is reversed relative to Three's listener.
      raylib.H.SetSoundPan(voice, 1 - playback.pan);
      raylib.H.SetSoundVolume(voice, nativeVolume(playback));
      raylib.H.SetSoundPitch(voice, nativePitch(playback));
      raylib.H.PlaySound(voice);
      return () => {
        if (!this.ready) return;
        try {
          raylib.H.StopSound(voice);
        } catch (error) {
          this.fail(error);
        }
      };
    } catch (error) {
      this.fail(error);
      return () => {};
    }
  }

  private fail(error: unknown): void {
    this.ready = false;
    console.warn(`[audio] disabled: ${error instanceof Error ? error.message : String(error)}`);
  }

  private getPool(cue: string) {
    const existing = this.pools.get(cue);
    if (existing) return existing;
    const wav = cueWav(cue);
    const wave = raylib.H.LoadWaveFromMemory(
      ".wav",
      Deno.UnsafePointer.of(wav) as Deno.PointerValue<number>,
      wav.byteLength,
    );
    if (!raylib.H.IsWaveValid(wave)) throw new Error(`could not load cue ${cue}`);
    let source: raylib.Sound;
    try {
      source = raylib.H.LoadSoundFromWave(wave);
    } finally {
      raylib.H.UnloadWave(wave);
    }
    // raylib 5.5 LoadSoundAlias dereferences the source buffer without checking for null.
    if (!raylib.H.IsSoundValid(source)) throw new Error(`could not create sound for ${cue}`);
    const pool = {
      source,
      aliases: [] as raylib.Sound[],
      cursor: 0,
    };
    this.pools.set(cue, pool);
    for (let i = 0; i < 7; i++) {
      const alias = raylib.H.LoadSoundAlias(source);
      if (!raylib.H.IsSoundValid(alias)) break;
      pool.aliases.push(alias);
    }
    return pool;
  }
}

function getDefaultRaylibPath(): string {
  return getRaylibLibraryPath();
}

export const CUE_SAMPLE_RATE = 44_100;
/** Cues registered at runtime, by name. */
const registeredCues = new Map<string, Float32Array>();

/**
 * Adds a cue for `playAtObject`: mono samples (-1..1) at 44.1 kHz. A name keeps the sound it first
 * played with for as long as the audio device is open.
 */
export function registerAudioCue(cue: string, samples: Float32Array): void {
  registeredCues.set(cue, samples);
}

/** Samples for {@link registerAudioCue} from a file's bytes; `type` is its ending, like `.ogg`. */
export function decodeAudio(bytes: Uint8Array<ArrayBuffer>, type: string): Float32Array {
  if (!raylib.isRaylibLoaded()) raylib.loadRaylib(getDefaultRaylibPath());
  const wave = raylib.H.LoadWaveFromMemory(
    type.toLowerCase(),
    Deno.UnsafePointer.of(bytes) as Deno.PointerValue<number>,
    bytes.byteLength,
  );
  if (!raylib.H.IsWaveValid(wave)) throw new Error(`cannot read it as ${type || "a sound"}`);
  const { frameCount, sampleRate, channels } = wave;
  let interleaved: Float32Array;
  try {
    const samples = raylib.H.LoadWaveSamples(wave);
    if (!samples) throw new Error("out of memory");
    interleaved = new Float32Array(
      Deno.UnsafePointerView.getArrayBuffer(
        samples as Deno.PointerObject,
        frameCount * channels * 4,
      ),
    ).slice();
    raylib.H.UnloadWaveSamples(samples);
  } finally {
    raylib.H.UnloadWave(wave);
  }
  return toCueSamples(interleaved, channels, sampleRate);
}

/** Interleaved channels at any rate as the mono samples cues have. */
export function toCueSamples(
  interleaved: Float32Array,
  channels: number,
  sampleRate: number,
): Float32Array {
  const frames = Math.floor(interleaved.length / channels);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) mono[i]! += interleaved[i * channels + c]! / channels;
  }
  if (sampleRate === CUE_SAMPLE_RATE) return mono;
  const step = sampleRate / CUE_SAMPLE_RATE;
  return Float32Array.from({ length: Math.round(frames / step) }, (_, i) => {
    const at = i * step;
    const before = Math.floor(at);
    const from = mono[before]!;
    return from + ((mono[before + 1] ?? from) - from) * (at - before);
  });
}

function cueSamples(cue: string): Float32Array {
  return registeredCues.get(cue) ?? makeClick(...getCueProfile(cue));
}

function cueWav(cue: string): Uint8Array<ArrayBuffer> {
  return encodeWav(cueSamples(cue));
}

function cueDurationMs(cue: string): number {
  const samples = registeredCues.get(cue);
  return samples ? samples.length / CUE_SAMPLE_RATE * 1000 : getCueProfile(cue)[1];
}

/** 16-bit WAV, mono or with interleaved channels. */
export function encodeWav(samples: Float32Array, channels = 1): Uint8Array<ArrayBuffer> {
  const sampleRate = CUE_SAMPLE_RATE;
  const frames = samples.length;
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const put = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  put(0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  put(8, "WAVE");
  put(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2 * channels, true);
  view.setUint16(32, 2 * channels, true);
  view.setUint16(34, 16, true);
  put(36, "data");
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) {
    view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32_767), true);
  }
  return bytes;
}

function makeClick(frequency: number, durationMs: number): Float32Array {
  const sampleRate = CUE_SAMPLE_RATE;
  const frames = Math.round(sampleRate * durationMs / 1000);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    // A few milliseconds of attack removes the hard discontinuity that reads
    // as a digital snap, while the longer tail stays audible across WASAPI's
    // ~30 ms device period.
    const attack = Math.min(1, t / 0.0035);
    const decay = Math.exp(-t * 48);
    const fade = Math.min(1, Math.max(0, (frames - i) / (sampleRate * 0.008)));
    const sample = (Math.sin(Math.PI * 2 * frequency * t) +
      0.22 * Math.sin(Math.PI * 2 * frequency * 2.03 * t)) * decay * fade;
    samples[i] = sample * attack * 7_000 / 32_767;
  }
  return samples;
}

function getCueProfile(cue: string): [frequency: number, durationMs: number] {
  if (cue === "enter") return [180, 68];
  if (cue === "backspace") return [145, 58];
  if (cue === "spacebar") return [118, 52];
  return [250, 40];
}

function findOutput<T extends RaylibAudioNode>(
  node: RaylibAudioNode,
  type: new (...args: never[]) => T,
): T | null {
  const seen = new Set<RaylibAudioNode>();
  const visit = (current: RaylibAudioNode): T | null => {
    if (seen.has(current)) return null;
    seen.add(current);
    if (current instanceof type) return current;
    for (const next of current.outputs) {
      const match = visit(next);
      if (match) return match;
    }
    return null;
  };
  return visit(node);
}
