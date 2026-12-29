/// <reference lib="deno.worker" />
self.onmessage = (event: MessageEvent<Int32Array>) => {
  Atomics.add(event.data, 0, 7);
  self.postMessage("added");
};
