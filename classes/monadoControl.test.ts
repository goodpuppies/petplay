import { assertEquals } from "@std/assert";
import { gameClients, MonadoControl } from "./monadoControl.ts";

Deno.test("only games lose their input, not PetPlay or other overlays", () => {
  // As WiVRn reports them: VRChat, PetPlay's overlay session, a program without a session.
  const clients = [{ id: 4, flags: 0b101111 }, { id: 13, flags: 0b111110 }, { id: 14, flags: 32 }];
  assertEquals(gameClients(clients), [4, 14]);
});

Deno.test("a runtime without libmonado is no error", () => {
  assertEquals(MonadoControl.connect("/nowhere/libmonado.so"), null);
});
