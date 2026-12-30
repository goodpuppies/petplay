import { assertEquals } from "@std/assert";
import { uiRootDrawOrder } from "./webxrRaythreeUi.ts";

const order = (...args: Parameters<typeof uiRootDrawOrder>) =>
  uiRootDrawOrder(...args).map(({ rootIndex }) => rootIndex);

Deno.test("UI is drawn far to near", () => {
  assertEquals(order(new Map([[0, 1], [1, 3], [2, 2]])), [1, 2, 0]);
});

Deno.test("a mark is drawn after a window that is nearer", () => {
  const depths = new Map([[0, 2], [1, 1], [2, 0.5]]);
  assertEquals(order(depths, [{ rootIndex: 0, sortOrder: 2 }, { rootIndex: 1 }]), [1, 2, 0]);
});
