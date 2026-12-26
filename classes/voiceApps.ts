/**
 * Voice and chat apps, left out of a machine's shared sound: a call holds other people's voices,
 * and whoever listens may be in it and would hear themselves. A call in a browser tab can't be
 * told from the browser's other sound.
 */
const NAMES = [
  // Discord and its other clients (Discord's own stream is called "WEBRTC VoiceEngine").
  "discord\\w*",
  "webrtc voiceengine",
  "vesktop",
  "equibop",
  "webcord",
  "legcord",
  "armcord",
  "goofcord",
  "dorion",
  // Matrix
  "element",
  "schildichat",
  "fluffychat",
  "neochat",
  "nheko",
  "cinny",
  "commet",
  // Others
  "mumble",
  "teamspeak\\w*",
  "ts3client\\w*",
  "signal",
  "telegram",
  "ayugram",
  "whatsapp",
  "zoom",
  "skype\\w*",
  "slack",
  "teams",
  "viber",
];
const VOICE_APP = new RegExp(`\\b(?:${NAMES.join("|")})\\b`, "i");

/** Whether an application, stream or executable name is a voice app's. */
export function isVoiceApp(name: string): boolean {
  return VOICE_APP.test(name);
}

/** The same apps for `petplay-media capture-audio --exclude`, which takes whole file names. */
export const VOICE_APP_EXECUTABLES: readonly string[] = [
  "discord.exe",
  "discordptb.exe",
  "discordcanary.exe",
  "vesktop.exe",
  "equibop.exe",
  "webcord.exe",
  "legcord.exe",
  "armcord.exe",
  "goofcord.exe",
  "dorion.exe",
  "element.exe",
  "schildichat.exe",
  "fluffychat.exe",
  "neochat.exe",
  "nheko.exe",
  "cinny.exe",
  "commet.exe",
  "mumble.exe",
  "teamspeak.exe",
  "ts3client_win64.exe",
  "ts3client_win32.exe",
  "signal.exe",
  "telegram.exe",
  "ayugram.exe",
  "whatsapp.exe",
  "zoom.exe",
  "skype.exe",
  "slack.exe",
  "teams.exe",
  "ms-teams.exe",
  "viber.exe",
];
