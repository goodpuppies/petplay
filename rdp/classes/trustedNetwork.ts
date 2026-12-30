/**
 * Who may use this computer's remote desktop (`remoteDesktopHost.ts`): the network decides, there
 * is no pairing. Tailscale has already checked who its devices belong to, so the host listens there
 * when it can, and on the local network only when this computer has no Tailscale.
 */
import { tailnetAddress } from "./tailnet.ts";

type Interface = Pick<Deno.NetworkInterfaceInfo, "name" | "family" | "address" | "netmask">;

const bits = (address: string): number | null => {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
};
const within = (address: string, base: string, mask: string) => {
  const [a, b, m] = [bits(address), bits(base), bits(mask)];
  return a != null && b != null && m != null && ((a & m) >>> 0) === ((b & m) >>> 0);
};
const isTailnet = (address: string) => within(address, "100.64.0.0", "255.192.0.0");
const isPrivate = (address: string) =>
  within(address, "10.0.0.0", "255.0.0.0") || within(address, "172.16.0.0", "255.240.0.0") ||
  within(address, "192.168.0.0", "255.255.0.0");
/** Networks of containers, virtual machines and VPNs, which are not the local network. */
const VIRTUAL = /^(docker|br-|virbr|veth|lxc|lxdbr|waydroid|podman|cni|tun|tap|wg|vethernet|vmnet)/i;

export function localNetworks(interfaces: Interface[]): Interface[] {
  return interfaces.filter((i) =>
    i.family === "IPv4" && isPrivate(i.address) && !VIRTUAL.test(i.name)
  );
}

/** Where to listen: the tailnet address, else the local network's; null with neither. */
export async function hostAddress(): Promise<string | null> {
  return await tailnetAddress() ?? localNetworks(Deno.networkInterfaces())[0]?.address ?? null;
}

/** Whether an address is on Tailscale, the local network or this device, and not the internet. */
export function isOwnNetwork(address: string): boolean {
  return isTailnet(address) || isPrivate(address) || within(address, "127.0.0.0", "255.0.0.0");
}

type TailscaleStatus = {
  Self?: { UserID?: number };
  Peer?: Record<string, { UserID?: number; Online?: boolean; TailscaleIPs?: string[] }>;
};

/** The addresses of the user's other Tailscale devices that are online. */
export function onlineDevices(status: TailscaleStatus): string[] {
  const user = status.Self?.UserID;
  return Object.values(status.Peer ?? {})
    .filter((peer) => peer.Online && user != null && peer.UserID === user)
    .flatMap((peer) => peer.TailscaleIPs?.find(isTailnet) ?? []);
}

export async function tailscaleDevices(): Promise<string[]> {
  try {
    const { success, stdout } = await new Deno.Command("tailscale", {
      args: ["status", "--json"],
      stdout: "piped",
      stderr: "null",
    }).output();
    return success ? onlineDevices(JSON.parse(new TextDecoder().decode(stdout))) : [];
  } catch {
    return [];
  }
}

/** The Tailscale user of an address; null when Tailscale cannot say. */
async function tailscaleUser(address: string): Promise<number | null> {
  try {
    const { success, stdout } = await new Deno.Command("tailscale", {
      args: ["whois", "--json", address],
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!success) return null;
    const user = JSON.parse(new TextDecoder().decode(stdout))?.UserProfile?.ID;
    return typeof user === "number" ? user : null;
  } catch {
    return null;
  }
}

/**
 * Whether a connection from `remote` to `local` (this computer's address it came in on) is one of
 * the user's own. A device someone else shared into the tailnet, or another user's, is not.
 */
export async function isTrusted(
  remote: string,
  local: string,
  interfaces: Interface[] = Deno.networkInterfaces(),
  userOf: (address: string) => Promise<number | null> = tailscaleUser,
): Promise<boolean> {
  if (within(remote, "127.0.0.0", "255.0.0.0")) return true;
  if (isTailnet(local)) {
    if (!isTailnet(remote)) return false;
    const [theirs, ours] = await Promise.all([userOf(remote), userOf(local)]);
    return theirs == null || ours == null || theirs === ours;
  }
  return localNetworks(interfaces).some((i) =>
    i.address === local && within(remote, i.address, i.netmask)
  );
}
