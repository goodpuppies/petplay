/** The stand-in GitHub for a worker mod code can be loaded into; slow, to see the wait for it. */
import { fakeGitHub } from "./github.ts";

export default function () {
  const github = fakeGitHub();
  github.delayMs = 400;
  github.install();
  return github.restore;
}
