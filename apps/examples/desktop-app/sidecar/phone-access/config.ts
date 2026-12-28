import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveClineDataDir } from "@cline/shared/storage";

export const DEFAULT_PHONE_PORT = 3127;

export type StoredPhoneDevice = {
	id: string;
	name: string;
	/** SHA-256 of the device's token. The token itself is only on the phone. */
	tokenHash: string;
	pairedAt: string;
	lastSeenAt: string;
};

export type PhoneAccessConfig = {
	version: 1;
	enabled: boolean;
	networkId: string | null;
	port: number;
	devices: StoredPhoneDevice[];
};

export function resolvePhoneAccessConfigPath(): string {
	return join(
		resolveClineDataDir(),
		"settings",
		"clients",
		"desktop",
		"phone-access.json",
	);
}

function isStoredDevice(value: unknown): value is StoredPhoneDevice {
	if (!value || typeof value !== "object") return false;
	const device = value as Record<string, unknown>;
	return (
		["id", "name", "pairedAt", "lastSeenAt"].every(
			(key) => typeof device[key] === "string",
		) &&
		typeof device.tokenHash === "string" &&
		/^[0-9a-f]{64}$/.test(device.tokenHash)
	);
}

/** An unreadable file means phone access is off and nothing is paired. */
export function readPhoneAccessConfig(
	path = resolvePhoneAccessConfigPath(),
): PhoneAccessConfig {
	let raw: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (parsed && typeof parsed === "object") {
			raw = parsed as Record<string, unknown>;
		}
	} catch {
		// Missing or damaged.
	}
	const port = raw.port;
	return {
		version: 1,
		enabled: raw.enabled === true,
		networkId: typeof raw.networkId === "string" ? raw.networkId : null,
		port:
			typeof port === "number" &&
			Number.isInteger(port) &&
			port > 0 &&
			port < 65536
				? port
				: DEFAULT_PHONE_PORT,
		devices: Array.isArray(raw.devices)
			? raw.devices.filter(isStoredDevice)
			: [],
	};
}

export function writePhoneAccessConfig(
	config: PhoneAccessConfig,
	path = resolvePhoneAccessConfigPath(),
): void {
	mkdirSync(dirname(path), { recursive: true });
	const tempPath = `${path}.${process.pid}.tmp`;
	writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	renameSync(tempPath, path);
}

export function hashDeviceToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export function createDevice(name: string): {
	device: StoredPhoneDevice;
	token: string;
} {
	const token = randomBytes(32).toString("base64url");
	const now = new Date().toISOString();
	return {
		token,
		device: {
			id: randomUUID(),
			name,
			tokenHash: hashDeviceToken(token),
			pairedAt: now,
			lastSeenAt: now,
		},
	};
}

/** A recognizable default name for the device list. */
export function deviceNameFromUserAgent(userAgent: string): string {
	if (/iPhone/i.test(userAgent)) return "iPhone";
	if (/iPad/i.test(userAgent)) return "iPad";
	if (/Android/i.test(userAgent)) {
		return /Mobile/i.test(userAgent) ? "Android phone" : "Android tablet";
	}
	if (/Macintosh/i.test(userAgent)) return "Mac or iPad browser";
	if (/Windows/i.test(userAgent)) return "Windows browser";
	return "Browser";
}
