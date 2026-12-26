/**
 * `libmonado`, the control side of the running Monado or WiVRn, for what OpenXR leaves out: keeping
 * the controllers from the game while they point at PetPlay, and battery levels. It is named in the
 * runtime's manifest; other OpenXR runtimes have none, and PetPlay does without.
 */
import type { BatteryReading, BatteryReadings } from "./environment/batteryStore.ts";
import { activeOpenXrRuntime } from "./openXrRuntimeManifest.ts";

const OK = 0;
const CLIENT_OVERLAY = 1 << 4;
const BLOCK_INPUTS = 1 << 2;
const NAME = 0;

const root = "pointer";
const SYMBOLS = {
  mnd_root_create: { parameters: ["buffer"], result: "i32" },
  mnd_root_destroy: { parameters: ["buffer"], result: "void" },
  mnd_root_update_client_list: { parameters: [root], result: "i32" },
  mnd_root_get_number_clients: { parameters: [root, "buffer"], result: "i32" },
  mnd_root_get_client_id_at_index: { parameters: [root, "u32", "buffer"], result: "i32" },
  mnd_root_get_client_state: { parameters: [root, "u32", "buffer"], result: "i32" },
  // API 1.6.
  mnd_root_set_client_io_blocks: { parameters: [root, "u32", "u32"], result: "i32" },
  mnd_root_get_device_count: { parameters: [root, "buffer"], result: "i32" },
  mnd_root_get_device_from_role: { parameters: [root, "buffer", "buffer"], result: "i32" },
  mnd_root_get_device_info_string: {
    parameters: [root, "u32", "i32", "buffer"],
    result: "i32",
  },
  mnd_root_get_device_battery_status: {
    parameters: [root, "u32", "buffer", "buffer", "buffer"],
    result: "i32",
  },
} as const;

/** Of the clients' states, the ones that are games: overlays, PetPlay included, keep their input. */
export function gameClients(clients: readonly { id: number; flags: number }[]): number[] {
  return clients.filter(({ flags }) => (flags & CLIENT_OVERLAY) === 0).map(({ id }) => id);
}

export class MonadoControl {
  private readonly handle = new BigUint64Array(1);
  private readonly u32 = new Uint32Array(1);

  private constructor(private readonly library: Deno.DynamicLibrary<typeof SYMBOLS>) {}

  /** Null without a runtime that has it. */
  static connect(path = activeOpenXrRuntime()?.controlLibrary): MonadoControl | null {
    if (!path) return null;
    let library;
    try {
      library = Deno.dlopen(path, SYMBOLS);
    } catch {
      return null; // Too old, or not installed.
    }
    const control = new MonadoControl(library);
    if (library.symbols.mnd_root_create(control.handle) === OK) return control;
    library.close();
    return null;
  }

  private get root(): Deno.PointerValue {
    return Deno.UnsafePointer.create(this.handle[0]!);
  }

  /**
   * Whether games get the controllers' buttons and sticks. The runtime blocks a whole program, not
   * one hand. It keeps the block until told otherwise, also when PetPlay is gone.
   */
  setGameInputBlocked(blocked: boolean): boolean {
    const s = this.library.symbols;
    if (s.mnd_root_update_client_list(this.root) !== OK) return false;
    if (s.mnd_root_get_number_clients(this.root, this.u32) !== OK) return false;
    const clients = [];
    for (let i = 0, count = this.u32[0]!; i < count; i++) {
      if (s.mnd_root_get_client_id_at_index(this.root, i, this.u32) !== OK) continue;
      const id = this.u32[0]!;
      if (s.mnd_root_get_client_state(this.root, id, this.u32) !== OK) continue;
      clients.push({ id, flags: this.u32[0]! });
    }
    let done = true;
    for (const id of gameClients(clients)) {
      done = s.mnd_root_set_client_io_blocks(this.root, id, blocked ? BLOCK_INPUTS : 0) === OK &&
        done;
    }
    return done;
  }

  batteries(): BatteryReadings {
    const s = this.library.symbols;
    const seen = new Set<number>();
    const out: BatteryReadings = {};
    for (const [key, role] of [["hmd", "head"], ["left", "left"], ["right", "right"]] as const) {
      const index = new Int32Array(1);
      const name = new TextEncoder().encode(`${role}\0`);
      if (s.mnd_root_get_device_from_role(this.root, name, index) !== OK || index[0]! < 0) continue;
      seen.add(index[0]!);
      const reading = this.battery(index[0]!);
      if (reading) out[key] = reading;
    }
    const trackers: NonNullable<BatteryReadings["trackers"]> = [];
    const count = s.mnd_root_get_device_count(this.root, this.u32) === OK ? this.u32[0]! : 0;
    for (let i = 0; i < count; i++) {
      const reading = seen.has(i) ? null : this.battery(i);
      if (reading) {
        const label = this.deviceName(i) ?? `Tracker ${trackers.length + 1}`;
        trackers.push({ id: `tracker-${i}`, label, ...reading });
      }
    }
    if (trackers.length > 0) out.trackers = trackers;
    return out;
  }

  private battery(index: number): BatteryReading | null {
    const present = new Uint8Array(1), charging = new Uint8Array(1), charge = new Float32Array(1);
    const result = this.library.symbols.mnd_root_get_device_battery_status(
      this.root,
      index,
      present,
      charging,
      charge,
    );
    if (result !== OK || !present[0]) return null;
    return {
      percent: Math.max(0, Math.min(100, charge[0]! * 100)),
      charging: charging[0] === 1,
    };
  }

  private deviceName(index: number): string | null {
    const out = new BigUint64Array(1);
    const result = this.library.symbols.mnd_root_get_device_info_string(
      this.root,
      index,
      NAME,
      out,
    );
    const text = result === OK ? Deno.UnsafePointer.create(out[0]!) : null;
    return text && new Deno.UnsafePointerView(text).getCString();
  }

  close(): void {
    this.library.symbols.mnd_root_destroy(this.handle);
    this.library.close();
  }
}
