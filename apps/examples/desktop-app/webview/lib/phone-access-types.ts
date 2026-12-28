/** Shared by the sidecar and the webview: what Settings → Phone shows. */

export type PhoneNetwork = {
	/** "tailscale", or the network interface name for a local network. */
	id: string;
	kind: "tailscale" | "lan";
	label: string;
	address: string;
};

export type PhoneDevice = {
	id: string;
	name: string;
	pairedAt: string;
	lastSeenAt: string;
	connected: boolean;
};

export type PhoneAccessStatus = {
	enabled: boolean;
	/** The network the user picked, even while it is unavailable. */
	networkId: string | null;
	networks: PhoneNetwork[];
	/** Set only while the phone server is listening. */
	url: string | null;
	error: string | null;
	devices: PhoneDevice[];
};

export type PhonePairing = {
	/** Shown to the user for typing by hand, as "ABCD-EFGH". */
	code: string;
	/** Encoded in the QR code. Carries the code in the URL fragment. */
	url: string;
	expiresAt: number;
};
