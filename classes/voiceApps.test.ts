import { assertEquals } from "@std/assert";
import { isVoiceApp, VOICE_APP_EXECUTABLES } from "./voiceApps.ts";

Deno.test("voice apps by the names they go by", () => {
  const voice = [
    "Discord",
    "DiscordCanary",
    "WEBRTC VoiceEngine",
    "vesktop",
    "Element",
    "element-desktop",
    "org.telegram.desktop",
    "teams-for-linux",
    "ts3client_linux_amd64",
    ...VOICE_APP_EXECUTABLES,
  ];
  assertEquals(voice.filter((name) => !isVoiceApp(name)), []);
  const others = ["Zen", "Firefox", "spotify", "elementary-music", "mpv", "Steam", "obs"];
  assertEquals(others.filter(isVoiceApp), []);
});
