/** Dev children use the same startup policy as the compiled dispatch entry. */
import { dispatchChildModule } from "./childModule.ts";
import { initializeLinuxScheduling } from "./linuxScheduling.ts";
import { initLogging } from "./logging.ts";
import { acquireWindowsHighResTimer } from "./windowsTimer.ts";

acquireWindowsHighResTimer();
initializeLinuxScheduling();
initLogging();
if (await dispatchChildModule(Deno.args) == null) {
  throw new Error("PetPlay child entry requires --petplay-run-module=<href>");
}
