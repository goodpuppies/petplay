/** Runs inside the `webxr` worker; counts itself in and out. */
const probe = globalThis as { __modProbe?: number };

export default function inWebxr() {
  probe.__modProbe = (probe.__modProbe ?? 0) + 1;
  return () => {
    probe.__modProbe = (probe.__modProbe ?? 1) - 1;
  };
}
