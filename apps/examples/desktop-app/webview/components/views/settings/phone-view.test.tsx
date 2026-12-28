// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PhoneAccessStatus } from "@/lib/phone-access-types";
import { PhoneContent } from "./phone-view";

const { invoke, listeners } = vi.hoisted(() => ({
	invoke: vi.fn(),
	listeners: new Set<() => void>(),
}));
vi.mock("@/lib/desktop-client", () => ({
	desktopClient: {
		invoke,
		subscribe: (_name: string, handler: () => void) => {
			listeners.add(handler);
			return () => listeners.delete(handler);
		},
	},
}));

let root: Root;
let container: HTMLDivElement;
let status: PhoneAccessStatus;

beforeEach(async () => {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	globalThis.ResizeObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
	status = {
		enabled: false,
		networkId: null,
		networks: [
			{
				id: "tailscale",
				kind: "tailscale",
				label: "Tailscale",
				address: "100.101.102.103",
			},
			{
				id: "en0",
				kind: "lan",
				label: "Local network (en0)",
				address: "192.168.1.20",
			},
		],
		url: null,
		error: null,
		devices: [],
	};
	invoke.mockReset().mockImplementation(async (command, args) => {
		if (command === "set_phone_access") {
			status = {
				...status,
				enabled: args.enabled,
				networkId: args.networkId ?? status.networkId,
				url: args.enabled ? "http://100.101.102.103:3127" : null,
			};
		}
		if (command === "create_phone_pairing") {
			return {
				code: "ABCD-EFGH",
				url: `${status.url}/#pair=ABCDEFGH`,
				expiresAt: Date.now() + 60_000,
			};
		}
		return status;
	});
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await act(async () => root.render(<PhoneContent />));
});
afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
});

const click = (selector: string) =>
	act(async () => container.querySelector<HTMLElement>(selector)?.click());
const clickText = (text: string) =>
	act(async () =>
		[...container.querySelectorAll("button")]
			.find((button) => button.textContent === text)
			?.click(),
	);

it("turns on with the most private network and warns about the other", async () => {
	expect(container.textContent).not.toContain("isn't encrypted");
	await click('[aria-label="Phone access"]');
	expect(invoke).toHaveBeenCalledWith("set_phone_access", {
		enabled: true,
		networkId: "tailscale",
	});
	await act(async () =>
		container
			.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]
			.click(),
	);
	expect(container.textContent).toContain("isn't encrypted");
});

it("shows a code until a phone uses it", async () => {
	await click('[aria-label="Phone access"]');
	await clickText("Pair a phone");
	expect(container.textContent).toContain("ABCD-EFGH");
	expect(container.querySelector("svg title")?.textContent).toBe(
		"Pairing code",
	);

	const now = new Date().toISOString();
	status = {
		...status,
		devices: [
			{
				id: "phone-1",
				name: "iPhone",
				pairedAt: now,
				lastSeenAt: now,
				connected: true,
			},
		],
	};
	await act(async () => {
		for (const listener of listeners) listener();
	});
	expect(container.textContent).not.toContain("ABCD-EFGH");
	expect(container.textContent).toContain("Connected now");
	await click('[aria-label="Remove iPhone"]');
	expect(invoke).toHaveBeenCalledWith("remove_phone_device", {
		deviceId: "phone-1",
	});
});

it("cancels an unused code when the page closes", async () => {
	await click('[aria-label="Phone access"]');
	await clickText("Pair a phone");
	await act(async () => root.render(null));
	expect(invoke).toHaveBeenCalledWith("cancel_phone_pairing");
});
