import { useSyncExternalStore } from "react";

/**
 * Whether this window is a paired phone rather than the desktop app. The phone
 * server sets the flag before the app loads (sidecar/phone-access/bootstrap.ts),
 * and CSS sees the same thing through the `phone:` variant.
 */
export function isPhone(): boolean {
	return (
		typeof window !== "undefined" &&
		(window as { __CLINE_PHONE__?: boolean }).__CLINE_PHONE__ === true
	);
}

const subscribeToNothing = () => () => {};

/** isPhone() for components that are part of the prerendered page. */
export function useIsPhone(): boolean {
	return useSyncExternalStore(subscribeToNothing, isPhone, () => false);
}

/**
 * A lost connection usually means the computer is asleep or out of reach. If
 * it answers and no longer knows this phone, reload to the pairing page.
 */
export async function reloadIfUnpaired(): Promise<void> {
	try {
		const response = await fetch("/phone/session", { cache: "no-store" });
		if (response.status === 401) window.location.reload();
	} catch {
		// Out of reach: the transport keeps retrying.
	}
}

export async function disconnectThisPhone(): Promise<void> {
	const response = await fetch("/phone/unpair", { method: "POST" });
	if (!response.ok && response.status !== 401) {
		throw new Error("Your computer didn't respond. Try again.");
	}
	window.location.reload();
}
