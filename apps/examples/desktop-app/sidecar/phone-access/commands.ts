import type { SidecarContext, SidecarWebSocketClient } from "../types";

export const PHONE_ACCESS_COMMANDS: ReadonlySet<string> = new Set([
	"get_phone_access",
	"set_phone_access",
	"create_phone_pairing",
	"cancel_phone_pairing",
	"remove_phone_device",
]);

/** Settings → Phone. Only the desktop window may manage phone access. */
export function handlePhoneAccessCommand(
	ctx: SidecarContext,
	command: string,
	args: Record<string, unknown> | undefined,
	connection: SidecarWebSocketClient | undefined,
): unknown {
	if (!connection?.data?.canApproveTools || connection.data.phoneDeviceId) {
		throw new Error("phone access requires a trusted desktop connection");
	}
	const phoneAccess = ctx.phoneAccess;
	if (!phoneAccess) throw new Error("Phone access isn't ready yet.");
	switch (command) {
		case "set_phone_access":
			if (typeof args?.enabled !== "boolean") {
				throw new Error("enabled must be a boolean");
			}
			return phoneAccess.setEnabled(
				args.enabled,
				typeof args.networkId === "string" ? args.networkId : undefined,
			);
		case "create_phone_pairing":
			return phoneAccess.createPairing();
		case "cancel_phone_pairing":
			phoneAccess.cancelPairing();
			return true;
		case "remove_phone_device":
			if (typeof args?.deviceId !== "string") {
				throw new Error("deviceId is required");
			}
			return phoneAccess.removeDevice(args.deviceId);
		default:
			return phoneAccess.status();
	}
}
