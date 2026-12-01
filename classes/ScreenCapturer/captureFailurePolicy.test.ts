import { assertEquals } from "@std/assert";
import { shouldRetryCaptureFailure } from "./captureFailurePolicy.ts";

Deno.test("capture retries unavailable services without repeating cancelled or ambiguous pickers", () => {
  for (
    const error of [
      "CreateSession: org.freedesktop.DBus.Error.ServiceUnknown",
      "No such interface org.freedesktop.portal.ScreenCast on object /org/freedesktop/portal/desktop",
      "The name org.freedesktop.portal.Desktop was not provided by any .service files",
      "Failed to connect to socket /run/user/1000/bus: Connection refused",
    ]
  ) assertEquals(shouldRetryCaptureFailure(error, false), true, error);
  for (
    const error of [
      "Start: User cancelled the interaction",
      "SelectSources: The user interaction was ended in some other way",
      "capture permission denied",
      "Start: org.freedesktop.DBus.Error.ServiceUnknown",
      "Did not get response",
      "unrecognized capture failure",
    ]
  ) assertEquals(shouldRetryCaptureFailure(error, false), false, error);
  assertEquals(shouldRetryCaptureFailure("PipeWire disconnected", true), true);
  assertEquals(shouldRetryCaptureFailure("permission denied", true), false);
});
