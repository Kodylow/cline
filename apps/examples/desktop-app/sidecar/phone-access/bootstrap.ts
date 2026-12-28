import { MODEL_SELECTION_STORAGE_KEY } from "../../webview/lib/model-selection";
import { WORKSPACE_SELECTION_STORAGE_KEY } from "../../webview/lib/workspace-paths";

/** The computer's most recent choices, so a new phone starts where it left off. */
export type PhoneStartingPoint = {
	provider?: string;
	model?: string;
	workspace?: string;
};

function initializePhone(seeds: Record<string, string>): void {
	const scope = window as unknown as Record<string, unknown>;
	const socketProtocol = location.protocol === "https:" ? "wss:" : "ws:";
	scope.__SIDECAR_WS_ENDPOINT__ = `${socketProtocol}//${location.host}/transport`;
	scope.__CLINE_PHONE__ = true;
	document.documentElement.dataset.clinePhone = "";
	try {
		for (const [key, value] of Object.entries(seeds)) {
			if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
		}
	} catch {
		// Private browsing can refuse storage; the app has its own defaults.
	}
	// Browsers leave these out on plain-HTTP pages, and the app relies on them.
	if (typeof crypto.randomUUID !== "function") {
		crypto.randomUUID = () => {
			const bytes = crypto.getRandomValues(new Uint8Array(16));
			bytes[6] = (bytes[6] & 0x0f) | 0x40;
			bytes[8] = (bytes[8] & 0x3f) | 0x80;
			const hex = Array.from(bytes, (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join("");
			return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
		};
	}
	if (!navigator.clipboard) {
		Object.defineProperty(navigator, "clipboard", {
			value: {
				writeText: async (text: string) => {
					const field = document.createElement("textarea");
					field.value = text;
					field.style.position = "fixed";
					field.style.opacity = "0";
					document.body.append(field);
					field.select();
					const copied = document.execCommand("copy");
					field.remove();
					if (!copied) throw new Error("Copy is not available");
				},
			},
		});
	}
	// Leave the document as React exported it, so hydration matches.
	document.currentScript?.remove();
}

/** Adds the phone setup as the first script in the exported index.html. */
export function injectPhoneBootstrap(
	html: string,
	start: PhoneStartingPoint,
): string {
	const seeds: Record<string, string> = {};
	if (start.provider) {
		seeds[MODEL_SELECTION_STORAGE_KEY] = JSON.stringify({
			lastProvider: start.provider,
			lastModelByProvider: start.model ? { [start.provider]: start.model } : {},
		});
	}
	if (start.workspace) {
		seeds[WORKSPACE_SELECTION_STORAGE_KEY] = JSON.stringify({
			environments: {
				local: {
					lastWorkspace: start.workspace,
					workspaces: [start.workspace],
				},
			},
		});
	}
	// "<" is escaped so no stored path or model id can close the script.
	const data = JSON.stringify(seeds).replace(/</g, "\\u003c");
	const script = `<script>(${initializePhone.toString()})(${data})</script>`;
	return html.replace(/<head[^>]*>/, (head) => `${head}${script}`);
}
