import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	PhoneAccessStatus,
	PhoneNetwork,
	PhonePairing,
} from "../../webview/lib/phone-access-types";
import type { PhoneStartingPoint } from "./bootstrap";
import {
	createDevice,
	deviceNameFromUserAgent,
	hashDeviceToken,
	type PhoneAccessConfig,
	readPhoneAccessConfig,
	type StoredPhoneDevice,
	writePhoneAccessConfig,
} from "./config";
import { createPhoneFetchHandler, type PhoneHttpServer } from "./http";
import { listPhoneNetworks } from "./networks";
import { PairingCode } from "./pairing";

/** Close code telling a phone its pairing was removed, not that it dropped. */
export const PHONE_UNPAIRED_CLOSE_CODE = 4401;

const PORT_ATTEMPTS = 10;
const NETWORK_CHECK_INTERVAL_MS = 15_000;
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;
const STARTING_POINT_TIMEOUT_MS = 3_000;

export type PhoneListener = {
	port: number;
	stop(closeActiveConnections?: boolean): void;
};

type PhoneConnection = {
	data?: { phoneDeviceId?: string };
	close?: (code?: number, reason?: string) => void;
};

export type PhoneAccessOptions = {
	/** Binds a server or throws, for example when the port is taken. */
	listen(options: {
		hostname: string;
		port: number;
		fetch: (
			req: Request,
			server: PhoneHttpServer,
		) => Promise<Response | undefined>;
	}): PhoneListener;
	connections(): Iterable<PhoneConnection>;
	startingPoint(): Promise<PhoneStartingPoint>;
	reportError(req: Request): Promise<Response>;
	onChange(): void;
	log(message: string, details?: Record<string, unknown>): void;
	listNetworks?: () => PhoneNetwork[];
	webRoot?: string;
	configPath?: string;
};

/** The exported web UI: beside the packaged backend, or in the source tree. */
export function resolveWebRoot(): string | undefined {
	return [
		fileURLToPath(new URL("./webview", import.meta.url)),
		fileURLToPath(new URL("../../webview/out", import.meta.url)),
	].find((path) => existsSync(join(path, "index.html")));
}

/**
 * Serves the desktop interface to paired phones. Off until the user turns it
 * on, bound to the one network they chose, and separate from the loopback
 * server the desktop window uses.
 */
export class PhoneAccess {
	private config: PhoneAccessConfig;
	private readonly pairing = new PairingCode();
	private listener: { server: PhoneListener; address: string } | null = null;
	private error: string | null = null;
	private networkTimer: ReturnType<typeof setInterval> | undefined;

	constructor(private readonly options: PhoneAccessOptions) {
		this.config = readPhoneAccessConfig(options.configPath);
	}

	/** Restores the saved state when the app starts. */
	start(): void {
		if (this.config.enabled) this.enable();
	}

	dispose(): void {
		clearInterval(this.networkTimer);
		this.networkTimer = undefined;
		this.stopListening();
	}

	status(): PhoneAccessStatus {
		const connected = new Set(
			[...this.options.connections()].map(
				(connection) => connection.data?.phoneDeviceId,
			),
		);
		return {
			enabled: this.config.enabled,
			networkId: this.config.networkId,
			networks: this.networks(),
			url: this.url(),
			error: this.error,
			devices: this.config.devices.map(
				({ tokenHash: _tokenHash, ...device }) => ({
					...device,
					connected: connected.has(device.id),
				}),
			),
		};
	}

	/** A paired phone that is asleep now may still come back. */
	canReconnect(): boolean {
		return this.listener !== null && this.config.devices.length > 0;
	}

	setEnabled(enabled: boolean, networkId?: string): PhoneAccessStatus {
		if (networkId !== undefined) {
			if (!this.networks().some((network) => network.id === networkId)) {
				throw new Error("That network is no longer available.");
			}
			this.config.networkId = networkId;
		}
		this.config.enabled = enabled;
		this.save();
		if (enabled) {
			this.enable();
		} else {
			this.pairing.cancel();
			this.error = null;
			this.dispose();
		}
		this.options.onChange();
		return this.status();
	}

	createPairing(): PhonePairing {
		const url = this.url();
		if (!url) throw new Error(this.error ?? "Turn on phone access first.");
		const { code, expiresAt } = this.pairing.issue();
		return { code, expiresAt, url: `${url}/#pair=${code}` };
	}

	cancelPairing(): void {
		this.pairing.cancel();
	}

	removeDevice(deviceId: string): PhoneAccessStatus {
		this.config.devices = this.config.devices.filter(
			(device) => device.id !== deviceId,
		);
		this.save();
		for (const connection of [...this.options.connections()]) {
			if (connection.data?.phoneDeviceId === deviceId) {
				connection.close?.(PHONE_UNPAIRED_CLOSE_CODE, "unpaired");
			}
		}
		this.options.onChange();
		return this.status();
	}

	private networks(): PhoneNetwork[] {
		return (this.options.listNetworks ?? listPhoneNetworks)();
	}

	private url(): string | null {
		return this.listener
			? `http://${this.listener.address}:${this.listener.server.port}`
			: null;
	}

	private save(): void {
		writePhoneAccessConfig(this.config, this.options.configPath);
	}

	private enable(): void {
		this.refreshListener();
		clearInterval(this.networkTimer);
		// Wi-Fi changes and Tailscale starting late both change the address.
		this.networkTimer = setInterval(() => {
			const before = `${this.url()}|${this.error}`;
			this.refreshListener();
			if (`${this.url()}|${this.error}` !== before) this.options.onChange();
		}, NETWORK_CHECK_INTERVAL_MS);
		this.networkTimer.unref?.();
	}

	/** Makes the listener match the chosen network's current address. */
	private refreshListener(): void {
		const network = this.networks().find(
			({ id }) => id === this.config.networkId,
		);
		if (!network) {
			this.stopListening();
			this.error = this.config.networkId
				? "Cline can't find the network you chose. Reconnect to it or pick another."
				: "Choose a network first.";
			return;
		}
		if (this.listener?.address === network.address) return;
		this.stopListening();
		const webRoot = this.options.webRoot ?? resolveWebRoot();
		if (!webRoot) {
			this.error =
				"The phone interface isn't built. Run `bun run build:web` and try again.";
			return;
		}
		let lastError: unknown;
		for (let offset = 0; offset < PORT_ATTEMPTS; offset += 1) {
			const port = this.config.port + offset;
			try {
				const server = this.options.listen({
					hostname: network.address,
					port,
					fetch: createPhoneFetchHandler({
						host: `${network.address}:${port}`,
						webRoot,
						authenticate: (token) => this.authenticate(token),
						redeem: (code) => this.pairing.redeem(code),
						pair: (userAgent) => this.pair(userAgent),
						unpair: (deviceId) => void this.removeDevice(deviceId),
						startingPoint: () => this.startingPoint(),
						reportError: this.options.reportError,
					}),
				});
				this.listener = { server, address: network.address };
				this.error = null;
				if (port !== this.config.port) {
					// Paired phones keep the address, so stay on the port that worked.
					this.config.port = port;
					this.save();
				}
				this.options.log("Phone access listening", {
					network: network.kind,
					port,
				});
				return;
			} catch (error) {
				lastError = error;
			}
		}
		this.error = `Couldn't start phone access: ${
			lastError instanceof Error ? lastError.message : String(lastError)
		}`;
	}

	private stopListening(): void {
		this.listener?.server.stop(true);
		this.listener = null;
	}

	private authenticate(token: string): StoredPhoneDevice | undefined {
		const tokenHash = hashDeviceToken(token);
		const device = this.config.devices.find(
			(candidate) => candidate.tokenHash === tokenHash,
		);
		if (
			device &&
			Date.now() - Date.parse(device.lastSeenAt) > LAST_SEEN_WRITE_INTERVAL_MS
		) {
			device.lastSeenAt = new Date().toISOString();
			this.save();
		}
		return device;
	}

	private pair(userAgent: string): string {
		const { device, token } = createDevice(deviceNameFromUserAgent(userAgent));
		this.config.devices.push(device);
		this.save();
		this.options.log("Phone paired", { device: device.name });
		this.options.onChange();
		return token;
	}

	private async startingPoint(): Promise<PhoneStartingPoint> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<PhoneStartingPoint>((resolve) => {
			timer = setTimeout(() => resolve({}), STARTING_POINT_TIMEOUT_MS);
		});
		return await Promise.race([
			this.options.startingPoint().catch(() => ({})),
			timeout,
		]).finally(() => clearTimeout(timer));
	}
}
