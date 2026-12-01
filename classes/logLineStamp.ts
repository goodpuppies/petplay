/**
 * Prefixes each line written to a log file with the local wall-clock time it started arriving
 * (`HH:MM:SS.mmm `), so a log shows how long startup and shutdown steps took. Applied by the log
 * writers to everything a run prints, including native libraries and the child processes that
 * inherit PetPlay's stdout/stderr. Keep one stamper per stream: a partial line stays open across
 * chunks, so the next chunk of that stream continues the line instead of stamping mid-line.
 */
export function logLineStamper(
  now: () => Date = () => new Date(),
): (chunk: Uint8Array) => Uint8Array {
  const encoder = new TextEncoder();
  let atLineStart = true;
  return (chunk) => {
    if (chunk.length === 0) return chunk;
    const stamp = encoder.encode(`${formatLogTime(now())} `);
    const parts: Uint8Array[] = [];
    let size = 0;
    let start = 0;
    while (start < chunk.length) {
      if (atLineStart) {
        parts.push(stamp);
        size += stamp.length;
      }
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline + 1;
      parts.push(chunk.subarray(start, end));
      size += end - start;
      atLineStart = newline !== -1;
      start = end;
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  };
}

export function formatLogTime(date: Date): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${
    pad(date.getMilliseconds(), 3)
  }`;
}
