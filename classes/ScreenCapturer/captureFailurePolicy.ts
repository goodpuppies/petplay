/** Retry infrastructure readiness failures, never a cancelled/denied or ambiguous picker. */
export function shouldRetryCaptureFailure(message: string, hadStarted: boolean): boolean {
  if (
    /cancel(?:led|ed)?|denied|permission|access.?denied|user interaction|portal response code/i
      .test(message)
  ) return false;
  if (hadStarted) return true;
  // These steps may already have shown a chooser; another automatic request could show it again.
  if (/\b(?:Start|SelectSources):|did not get (?:response|any streams)/i.test(message)) {
    return false;
  }
  return /(?:ServiceUnknown|NameHasNoOwner)|No such interface.*org\.freedesktop\.portal\.ScreenCast|(?:name|service).*org\.freedesktop\.portal\.Desktop.*(?:not provided|not found|not owned)|DBUS_SESSION_BUS_ADDRESS.*(?:not|missing|unset)|(?:failed|unable) to connect.*(?:session bus|\/bus\b|\/dbus[-/])/i
    .test(message);
}
