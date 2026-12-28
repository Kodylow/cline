import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PhoneNetwork } from "../../webview/lib/phone-access-types";
import { PHONE_COOKIE, type PhoneHttpServer } from "./http";
import { PHONE_UNPAIRED_CLOSE_CODE, PhoneAccess } from "./index";
import { listPhoneNetworks } from "./networks";
import { MAX_PAIRING_ATTEMPTS, PAIRING_TTL_MS, PairingCode } from "./pairing";
import {
	isPhoneCommandAllowed,
	isPhoneEventAllowed,
	redactForPhone,
} from "./policy";

const LAN: PhoneNetwork = {
	id: "en0",
	kind: "lan",
	label: "Local network (en0)",
	address: "192.168.1.20",
};

function ipv4(address: string, internal = false) {
	return [{ address, family: "IPv4", internal }] as never;
}

describe("listPhoneNetworks", () => {
	it("offers Tailscale first, then private networks, and nothing else", () => {
		expect(
			listPhoneNetworks({
				lo0: ipv4("127.0.0.1", true),
				en0: ipv4("192.168.1.20"),
				utun4: ipv4("100.101.102.103"),
				docker0: ipv4("172.17.0.1"),
				en7: ipv4("203.0.113.9"),
				rmnet0: ipv4("100.64.3.2"),
			}).map(({ kind, address }) => [kind, address]),
		).toEqual([
			["tailscale", "100.101.102.103"],
			["lan", "192.168.1.20"],
		]);
	});
});

describe("PairingCode", () => {
	it("works once, typed in any case with or without the dash", () => {
		const pairing = new PairingCode();
		const { code } = pairing.issue();
		expect(pairing.redeem(code.replace("-", " ").toLowerCase())).toBe("ok");
		expect(pairing.redeem(code)).toBe("expired");
	});

	it("expires, and is replaced by a newer code", () => {
		let now = 0;
		const pairing = new PairingCode(() => now);
		const first = pairing.issue().code;
		const second = pairing.issue().code;
		expect(pairing.redeem(first)).toBe("wrong");
		now = PAIRING_TTL_MS;
		expect(pairing.redeem(second)).toBe("expired");
	});

	it("is discarded after repeated wrong guesses", () => {
		const pairing = new PairingCode();
		const { code } = pairing.issue();
		for (let guess = 1; guess < MAX_PAIRING_ATTEMPTS; guess += 1) {
			expect(pairing.redeem("0000-0000")).toBe("wrong");
		}
		expect(pairing.redeem("0000-0000")).toBe("expired");
		expect(pairing.redeem(code)).toBe("expired");
	});
});

describe("phone policy", () => {
	it("refuses commands nobody has allowed", () => {
		expect(isPhoneCommandAllowed("respond_tool_approval")).toBe(true);
		for (const command of [
			"create_phone_pairing",
			"save_provider_settings",
			"open_external_url",
			"a_command_added_later",
		]) {
			expect(isPhoneCommandAllowed(command)).toBe(false);
		}
		expect(
			isPhoneCommandAllowed("chat_session_command", {
				request: { action: "send" },
			}),
		).toBe(true);
		expect(
			isPhoneCommandAllowed("chat_session_command", {
				request: { action: "handoff" },
			}),
		).toBe(false);
		expect(isPhoneEventAllowed("chat_event")).toBe(true);
		expect(isPhoneEventAllowed("phone_access_changed")).toBe(false);
	});

	it("strips credentials and settings from the provider catalog", () => {
		expect(
			redactForPhone("list_provider_catalog", {
				settingsPath: "/home/me/.cline/providers.json",
				providers: [
					{
						id: "openai",
						name: "OpenAI",
						apiKey: "sk-secret",
						baseUrl: "https://user:pass@proxy",
						headers: { authorization: "secret" },
					},
				],
			}),
		).toEqual({
			settingsPath: "",
			providers: [{ id: "openai", name: "OpenAI" }],
		});
	});
});

describe("PhoneAccess", () => {
	let dir: string;
	let networks: PhoneNetwork[];
	let connections: Array<{
		data: { phoneDeviceId: string };
		close: () => void;
	}>;
	let busyPorts: Set<number>;
	let handler:
		| ((req: Request, server: PhoneHttpServer) => Promise<Response | undefined>)
		| undefined;
	let upgrade: ReturnType<typeof vi.fn>;
	let access: PhoneAccess;

	const create = () =>
		new PhoneAccess({
			listen: ({ hostname, port, fetch }) => {
				if (busyPorts.has(port)) throw new Error("in use");
				busyPorts.add(port);
				handler = fetch;
				// Bun's server has a read-only `address`, unlike a plain object.
				return Object.freeze({
					address: { address: hostname },
					port,
					stop: () => {
						busyPorts.delete(port);
						handler = undefined;
					},
				});
			},
			connections: () => connections,
			startingPoint: async () => ({
				provider: "openai",
				model: "m",
				workspace: "/work/</script>",
			}),
			reportError: async () => new Response(null, { status: 202 }),
			onChange: () => {},
			log: () => {},
			listNetworks: () => networks,
			webRoot: join(dir, "web"),
			configPath: join(dir, "phone-access.json"),
		});

	const request = async (
		path: string,
		{
			host = "192.168.1.20:3127",
			headers = {},
			...init
		}: RequestInit & { host?: string; headers?: Record<string, string> } = {},
	): Promise<Response | undefined> => {
		const req = new Request(`http://192.168.1.20:3127${path}`, init);
		// Request drops the forbidden host, origin and cookie headers.
		const all = new Headers({ host, ...headers });
		Object.defineProperty(req, "headers", { value: all });
		return await handler?.(req, { upgrade } as unknown as PhoneHttpServer);
	};
	const origin = "http://192.168.1.20:3127";
	const pair = async (code: string) =>
		await request("/phone/pair", {
			method: "POST",
			headers: { origin, "user-agent": "Mozilla/5.0 (iPhone)" },
			body: JSON.stringify({ code }),
		});
	const pairPhone = async (): Promise<string> => {
		const response = await pair(access.createPairing().code);
		return response?.headers.get("set-cookie")?.split(";")[0] ?? "";
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "phone-access-"));
		mkdirSync(join(dir, "web", "_next", "static"), { recursive: true });
		writeFileSync(
			join(dir, "web", "index.html"),
			"<html><head></head><body>App</body></html>",
		);
		writeFileSync(join(dir, "web", "_next", "static", "a.js"), "app()");
		writeFileSync(join(dir, "secret.txt"), "secret");
		networks = [LAN];
		connections = [];
		busyPorts = new Set();
		handler = undefined;
		upgrade = vi.fn(() => true);
		access = create();
	});
	afterEach(() => {
		access.dispose();
		rmSync(dir, { recursive: true, force: true });
	});

	it("listens only while it is on, and restores that at startup", () => {
		access.start();
		expect(access.status()).toMatchObject({ enabled: false, url: null });
		expect(handler).toBeUndefined();

		expect(access.setEnabled(true, "en0")).toMatchObject({
			url: origin,
			error: null,
		});
		access.dispose();
		access = create();
		access.start();
		expect(access.status().url).toBe(origin);

		access.setEnabled(false);
		expect(handler).toBeUndefined();
		expect(() => access.createPairing()).toThrow("Turn on phone access first");
	});

	it("takes one free port and keeps it", () => {
		busyPorts.add(3127);
		access.setEnabled(true, "en0");
		expect(access.status().url).toBe("http://192.168.1.20:3128");
		expect([...busyPorts]).toEqual([3127, 3128]);
		access.dispose();
		busyPorts.clear();
		access = create();
		access.start();
		expect(access.status().url).toBe("http://192.168.1.20:3128");
	});

	it("follows the chosen network and never falls back to another", () => {
		vi.useFakeTimers();
		try {
			access.setEnabled(true, "en0");
			networks = [{ ...LAN, address: "192.168.1.99" }];
			vi.advanceTimersByTime(20_000);
			expect(access.status().url).toBe("http://192.168.1.99:3127");
			networks = [{ ...LAN, id: "en5" }];
			vi.advanceTimersByTime(20_000);
			expect(access.status()).toMatchObject({
				url: null,
				error: expect.stringContaining("can't find the network"),
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("pairs a phone with a private cookie and stores only its hash", async () => {
		access.setEnabled(true, "en0");
		const { code, url } = access.createPairing();
		expect(url).toMatch(/^http:\/\/192\.168\.1\.20:3127\/#pair=/);
		const response = await pair(code);
		const setCookie = response?.headers.get("set-cookie") ?? "";
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Strict");

		const token = setCookie.split(";")[0].slice(PHONE_COOKIE.length + 1);
		const path = join(dir, "phone-access.json");
		expect(readFileSync(path, "utf8")).not.toContain(token);
		if (process.platform !== "win32") {
			expect(statSync(path).mode & 0o777).toBe(0o600);
		}
		expect(access.status().devices).toEqual([
			expect.objectContaining({ name: "iPhone", connected: false }),
		]);
		expect(JSON.stringify(access.status())).not.toContain("tokenHash");
		expect((await pair(code))?.status).toBe(403);
	});

	it("gives an unpaired browser the pairing page and nothing else", async () => {
		access.setEnabled(true, "en0");
		expect(await (await request("/"))?.text()).toContain("Connect to Cline");
		for (const path of ["/index.html", "/_next/static/a.js", "/transport"]) {
			expect((await request(path, { headers: { origin } }))?.status).toBe(401);
		}
		expect(upgrade).not.toHaveBeenCalled();
	});

	it("refuses other hosts and origins, even with a paired phone's cookie", async () => {
		access.setEnabled(true, "en0");
		const cookie = await pairPhone();
		expect(
			(await request("/", { host: "evil.example", headers: { cookie } }))
				?.status,
		).toBe(403);
		for (const headers of [
			{ cookie, origin: "http://evil.example" },
			{ cookie },
		] as Array<Record<string, string>>) {
			expect((await request("/transport", { headers }))?.status).toBe(403);
			expect(
				(await request("/phone/unpair", { method: "POST", headers }))?.status,
			).toBe(403);
		}
		expect(upgrade).not.toHaveBeenCalled();
		expect(access.status().devices).toHaveLength(1);
	});

	it("serves a paired phone the app and its connection", async () => {
		access.setEnabled(true, "en0");
		const cookie = await pairPhone();
		const page = await (await request("/", { headers: { cookie } }))?.text();
		expect(page).toContain("__SIDECAR_WS_ENDPOINT__");
		// A stored path must not be able to close the script.
		expect(page?.match(/<\/script>/g)).toHaveLength(1);
		expect(
			await (
				await request("/_next/static/a.js", { headers: { cookie } })
			)?.text(),
		).toBe("app()");
		for (const path of ["/../secret.txt", "/%2e%2e/secret.txt"]) {
			expect((await request(path, { headers: { cookie } }))?.status).toBe(404);
		}
		await request("/transport", { headers: { cookie, origin } });
		expect(upgrade).toHaveBeenCalledWith(expect.anything(), {
			data: {
				canApproveTools: true,
				phoneDeviceId: access.status().devices[0].id,
			},
		});
	});

	it("cuts off a removed phone at once", async () => {
		access.setEnabled(true, "en0");
		const cookie = await pairPhone();
		const { id } = access.status().devices[0];
		const removed = { data: { phoneDeviceId: id }, close: vi.fn() };
		const other = { data: { phoneDeviceId: "other" }, close: vi.fn() };
		connections = [removed, other];
		expect(access.status().devices[0].connected).toBe(true);
		expect(access.canReconnect()).toBe(true);

		access.removeDevice(id);
		expect(removed.close).toHaveBeenCalledWith(
			PHONE_UNPAIRED_CLOSE_CODE,
			"unpaired",
		);
		expect(other.close).not.toHaveBeenCalled();
		expect(access.canReconnect()).toBe(false);
		expect(
			(await request("/phone/session", { headers: { cookie } }))?.status,
		).toBe(401);
	});
});
