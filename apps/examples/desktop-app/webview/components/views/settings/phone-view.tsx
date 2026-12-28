"use client";

import { Switch } from "@cline/ui";
import { Smartphone, TriangleAlert } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { desktopClient } from "@/lib/desktop-client";
import type {
	PhoneAccessStatus,
	PhoneDevice,
	PhonePairing,
} from "@/lib/phone-access-types";
import { cn } from "@/lib/utils";
import { PageFrame, PageHeader } from "../page-layout";

const TAILSCALE_URL = "https://tailscale.com/download";

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function formatLastSeen(device: PhoneDevice): string {
	if (device.connected) return "Connected now";
	return `Last used ${new Date(device.lastSeenAt).toLocaleString(undefined, {
		dateStyle: "medium",
		timeStyle: "short",
	})}`;
}

export function PhoneContent() {
	const [status, setStatus] = useState<PhoneAccessStatus | null>(null);
	const [pairing, setPairing] = useState<PhonePairing | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const pairingRef = useRef<PhonePairing | null>(null);
	pairingRef.current = pairing;
	const deviceIdsRef = useRef<Set<string>>(new Set());

	const applyStatus = useCallback((next: PhoneAccessStatus) => {
		// A device that wasn't here before has just used the code on screen.
		const paired = next.devices.some(
			(device) => !deviceIdsRef.current.has(device.id),
		);
		deviceIdsRef.current = new Set(next.devices.map((device) => device.id));
		// The code's link holds the old address once the server moves.
		if (paired || !next.url || !pairingRef.current?.url.startsWith(next.url)) {
			setPairing(null);
		}
		setStatus(next);
	}, []);

	useEffect(() => {
		let current = true;
		const refresh = async () => {
			try {
				const next =
					await desktopClient.invoke<PhoneAccessStatus>("get_phone_access");
				if (current) applyStatus(next);
			} catch (cause) {
				if (current) setError(errorText(cause));
			}
		};
		void refresh();
		const unsubscribe = desktopClient.subscribe(
			"phone_access_changed",
			() => void refresh(),
		);
		return () => {
			current = false;
			unsubscribe();
			// Leaving the page takes the code off screen, so stop accepting it.
			if (pairingRef.current) {
				void desktopClient.invoke("cancel_phone_pairing").catch(() => {});
			}
		};
	}, [applyStatus]);

	useEffect(() => {
		if (!pairing) return;
		const timer = setTimeout(
			() => setPairing(null),
			Math.max(0, pairing.expiresAt - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [pairing]);

	const run = async (action: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await action();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const setAccess = (enabled: boolean, networkId?: string) =>
		run(async () =>
			applyStatus(
				await desktopClient.invoke<PhoneAccessStatus>("set_phone_access", {
					enabled,
					networkId,
				}),
			),
		);

	const showCode = () =>
		run(async () =>
			setPairing(
				await desktopClient.invoke<PhonePairing>("create_phone_pairing"),
			),
		);

	const removeDevice = (deviceId: string) =>
		run(async () =>
			applyStatus(
				await desktopClient.invoke<PhoneAccessStatus>("remove_phone_device", {
					deviceId,
				}),
			),
		);

	const networks = status?.networks ?? [];
	const chosen =
		networks.find((network) => network.id === status?.networkId) ?? networks[0];
	const problem = error ?? (status?.enabled ? status.error : null);

	return (
		<PageFrame>
			<PageHeader
				description="Watch, steer and approve your sessions from your phone's browser. Everything still runs on this computer, so keep it awake with Cline open."
				title="Phone"
			/>
			<section className="max-w-344">
				<div className="flex items-center justify-between gap-5 border-b py-4">
					<div className="flex flex-col gap-1">
						<p className="text-base font-semibold text-foreground">
							Phone access
						</p>
						<p className="text-sm text-muted-foreground">
							{status && networks.length === 0
								? "Connect this computer to Wi-Fi or Tailscale to turn this on."
								: "Let phones you pair open Cline on this computer. A paired phone can run commands here, so only pair your own."}
						</p>
					</div>
					<Switch
						aria-label="Phone access"
						checked={status?.enabled ?? false}
						disabled={
							!status || busy || (!status.enabled && networks.length === 0)
						}
						onCheckedChange={(checked) =>
							void setAccess(checked, checked ? chosen?.id : undefined)
						}
					/>
				</div>

				{problem ? (
					<p className="border-b py-4 text-sm text-destructive" role="alert">
						{problem}
					</p>
				) : null}

				{networks.length > 0 ? (
					<fieldset className="border-b py-4" disabled={busy}>
						<legend className="float-left mb-3 text-base font-semibold text-foreground">
							Network
						</legend>
						<div className="clear-both flex flex-col gap-2">
							{networks.map((network) => (
								<label
									className={cn(
										"flex cursor-pointer items-center gap-3 rounded-lg border px-4 py-3",
										network.id === chosen?.id
											? "border-primary"
											: "hover:bg-surface-hover",
									)}
									key={network.id}
								>
									<input
										checked={network.id === chosen?.id}
										className="accent-primary"
										name="phone-network"
										onChange={() =>
											void setAccess(status?.enabled ?? false, network.id)
										}
										type="radio"
									/>
									<span className="flex min-w-0 flex-col">
										<span className="text-sm font-medium text-foreground">
											{network.label}
										</span>
										<span className="text-sm text-muted-foreground">
											{network.kind === "tailscale"
												? "Encrypted. Works anywhere your phone is signed in to the same Tailscale network."
												: `Works while your phone is on the same network. ${network.address}`}
										</span>
									</span>
								</label>
							))}
						</div>
						{chosen?.kind === "lan" ? (
							<p className="mt-3 flex items-start gap-2 text-sm text-muted-foreground">
								<TriangleAlert
									aria-hidden="true"
									className="mt-0.5 size-4 shrink-0 text-warning"
								/>
								<span>
									This connection isn't encrypted. Someone else on the network
									could read it and take over the phone's access, so use it only
									on a network you trust. For anywhere else,{" "}
									<button
										className="underline underline-offset-2 hover:text-foreground"
										onClick={() =>
											void desktopClient
												.invoke("open_external_url", { url: TAILSCALE_URL })
												.catch((cause) => setError(errorText(cause)))
										}
										type="button"
									>
										set up Tailscale
									</button>{" "}
									on both devices.
								</span>
							</p>
						) : null}
					</fieldset>
				) : null}

				{status?.enabled && status.url ? (
					<div className="border-b py-4">
						{pairing ? (
							<div className="flex items-center gap-6 max-[720px]:flex-col max-[720px]:items-start">
								{/* Scanners need dark modules on white in either theme. */}
								<QRCodeSVG
									className="shrink-0 rounded-lg"
									marginSize={3}
									size={208}
									title="Pairing code"
									value={pairing.url}
								/>
								<div className="flex flex-col gap-2">
									<p className="text-base font-semibold text-foreground">
										Scan this with your phone's camera
									</p>
									<p className="text-sm text-muted-foreground">
										Or open{" "}
										<span className="cline-chat-selectable font-mono text-foreground">
											{status.url}
										</span>{" "}
										and enter this code:
									</p>
									<p className="cline-chat-selectable font-mono text-2xl font-semibold tracking-wider text-foreground">
										{pairing.code}
									</p>
									<p className="text-sm text-muted-foreground">
										It works once and expires at{" "}
										{new Date(pairing.expiresAt).toLocaleTimeString(undefined, {
											timeStyle: "short",
										})}
										.
									</p>
								</div>
							</div>
						) : (
							<Button
								disabled={busy}
								onClick={() => void showCode()}
								type="button"
							>
								<Smartphone className="size-4" />
								Pair a phone
							</Button>
						)}
					</div>
				) : null}

				{status && status.devices.length > 0 ? (
					<div className="py-4">
						<h2 className="text-base font-semibold text-foreground">
							Paired phones
						</h2>
						<ul className="mt-2 divide-y">
							{status.devices.map((device) => (
								<li
									className="flex items-center justify-between gap-4 py-3"
									key={device.id}
								>
									<div className="min-w-0">
										<p className="truncate text-sm font-medium text-foreground">
											{device.name}
										</p>
										<p className="text-sm text-muted-foreground">
											{formatLastSeen(device)}
										</p>
									</div>
									<Button
										aria-label={`Remove ${device.name}`}
										disabled={busy}
										onClick={() => void removeDevice(device.id)}
										size="sm"
										type="button"
										variant="outline"
									>
										Remove
									</Button>
								</li>
							))}
						</ul>
					</div>
				) : null}
			</section>
		</PageFrame>
	);
}
