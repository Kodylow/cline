import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import type { PhoneNetwork } from "../../webview/lib/phone-access-types";

export const TAILSCALE_NETWORK_ID = "tailscale";

// Container, VM and tunnel adapters have private addresses a phone cannot reach.
const VIRTUAL_INTERFACE =
	/^(docker|br-|veth|virbr|vmnet|vboxnet|bridge|utun|tun|tap|wg|zt|cni|flannel|podman|lo)|vEthernet|WSL|VirtualBox|VMware|Hyper-V/i;

function ipv4Octets(address: string): number[] {
	return address.split(".").map(Number);
}

/** Tailscale assigns node addresses from the CGNAT block 100.64.0.0/10. */
function isCarrierGradeNat(address: string): boolean {
	const [a, b] = ipv4Octets(address);
	return a === 100 && b >= 64 && b <= 127;
}

function isPrivateLan(address: string): boolean {
	const [a, b] = ipv4Octets(address);
	return (
		a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
	);
}

/**
 * Networks a phone could reach this computer on, most private first. Public
 * addresses are never offered: the phone server speaks plain HTTP.
 */
export function listPhoneNetworks(
	interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): PhoneNetwork[] {
	const tailscale: PhoneNetwork[] = [];
	const lan: PhoneNetwork[] = [];
	for (const [name, addresses] of Object.entries(interfaces)) {
		for (const { address, family, internal } of addresses ?? []) {
			if (internal || family !== "IPv4") continue;
			// Tailscale's adapter is "utunN" on macOS, so check the address
			// before the name. Other carrier-grade NAT addresses belong to an ISP.
			if (
				isCarrierGradeNat(address) &&
				/^(tailscale|utun|ts)/i.test(name) &&
				tailscale.length === 0
			) {
				tailscale.push({
					id: TAILSCALE_NETWORK_ID,
					kind: "tailscale",
					label: "Tailscale",
					address,
				});
			} else if (
				isPrivateLan(address) &&
				!VIRTUAL_INTERFACE.test(name) &&
				!lan.some((network) => network.id === name)
			) {
				lan.push({
					id: name,
					kind: "lan",
					label: `Local network (${name})`,
					address,
				});
			}
		}
	}
	return [...tailscale, ...lan];
}
