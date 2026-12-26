/**
 * Ends helper programs on Windows that outlived the PetPlay that started them. A helper exits when
 * its input closes, but one was found still running after an update: its file could not be deleted,
 * and it kept its ports.
 */
const symbols = {
  CreateToolhelp32Snapshot: { parameters: ["u32", "u32"], result: "usize" },
  Process32FirstW: { parameters: ["usize", "buffer"], result: "i32" },
  Process32NextW: { parameters: ["usize", "buffer"], result: "i32" },
  OpenProcess: { parameters: ["u32", "i32", "u32"], result: "usize" },
  GetProcessTimes: {
    parameters: ["usize", "buffer", "buffer", "buffer", "buffer"],
    result: "i32",
  },
  QueryFullProcessImageNameW: { parameters: ["usize", "u32", "buffer", "buffer"], result: "i32" },
  TerminateProcess: { parameters: ["usize", "u32"], result: "i32" },
  WaitForSingleObject: { parameters: ["usize", "u32"], result: "u32" },
  CloseHandle: { parameters: ["usize"], result: "i32" },
} as const;
const TH32CS_SNAPPROCESS = 2;
const INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;
const PROCESS_TERMINATE = 0x1;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x10_0000;
/** `PROCESSENTRY32W` on 64-bit Windows. */
const ENTRY = { size: 568, pid: 8, parent: 32, name: 44 };
/** Its file can be deleted once it is gone. */
const EXIT_WAIT_MS = 1_000;

type Kernel32 = Deno.DynamicLibrary<typeof symbols>["symbols"];
type Process = { pid: number; parent: number; name: string };

function wideString(bytes: Uint8Array, offset = 0): string {
  const text = new TextDecoder("utf-16le").decode(bytes.subarray(offset));
  const end = text.indexOf("\0");
  return end < 0 ? text : text.slice(0, end);
}

function processes(kernel32: Kernel32): Process[] {
  const snapshot = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot === INVALID_HANDLE) return [];
  try {
    const entry = new Uint8Array(ENTRY.size);
    const view = new DataView(entry.buffer);
    view.setUint32(0, ENTRY.size, true);
    const found: Process[] = [];
    let more = kernel32.Process32FirstW(snapshot, entry);
    while (more !== 0) {
      found.push({
        pid: view.getUint32(ENTRY.pid, true),
        parent: view.getUint32(ENTRY.parent, true),
        name: wideString(entry, ENTRY.name),
      });
      more = kernel32.Process32NextW(snapshot, entry);
    }
    return found;
  } finally {
    kernel32.CloseHandle(snapshot);
  }
}

/** When a process started, or `null` if Windows does not say. */
function startedAt(kernel32: Kernel32, handle: bigint): bigint | null {
  const created = new BigUint64Array(1);
  const other = () => new BigUint64Array(1);
  return kernel32.GetProcessTimes(handle, created, other(), other(), other()) === 0
    ? null
    : created[0];
}

/** Whether the process that started `child` still runs; when unsure, yes. */
function parentRuns(kernel32: Kernel32, all: Process[], child: Process, handle: bigint): boolean {
  if (!all.some((process) => process.pid === child.parent)) return false;
  const parent = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, child.parent);
  if (parent === 0n) return true;
  try {
    const parentStart = startedAt(kernel32, parent);
    const childStart = startedAt(kernel32, handle);
    // Windows gives the numbers of ended processes to new ones: a parent is older than its child.
    return parentStart == null || childStart == null || parentStart <= childStart;
  } finally {
    kernel32.CloseHandle(parent);
  }
}

/**
 * Ends every process running a file in `dir` whose name `matches`, if what started it is gone.
 * Those of another PetPlay that still runs are left alone.
 * @returns how many it ended
 */
export function endLeftoverProcesses(dir: string, matches: (file: string) => boolean): number {
  if (Deno.build.os !== "windows") return 0;
  let library: Deno.DynamicLibrary<typeof symbols> | null = null;
  let ended = 0;
  try {
    library = Deno.dlopen("kernel32.dll", symbols);
    const kernel32 = library.symbols;
    const all = processes(kernel32);
    const folder = dir.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
    for (const process of all) {
      if (!matches(process.name)) continue;
      const handle = kernel32.OpenProcess(
        PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
        0,
        process.pid,
      );
      if (handle === 0n) continue;
      try {
        const path = new Uint8Array(2 * 32_768);
        const length = new Uint32Array([32_768]);
        if (kernel32.QueryFullProcessImageNameW(handle, 0, path, length) === 0) continue;
        if (wideString(path).toLowerCase() !== `${folder}\\${process.name.toLowerCase()}`) continue;
        if (parentRuns(kernel32, all, process, handle)) continue;
        if (kernel32.TerminateProcess(handle, 1) === 0) continue;
        kernel32.WaitForSingleObject(handle, EXIT_WAIT_MS);
        ended++;
      } finally {
        kernel32.CloseHandle(handle);
      }
    }
  } catch {
    // Cleaning up is never worth failing a start for.
  } finally {
    library?.close();
  }
  return ended;
}
