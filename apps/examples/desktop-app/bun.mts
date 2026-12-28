import { cp, rm } from "node:fs/promises";
import { $ } from "bun";
import { resolveTargetTriple } from "./scripts/build-desktop-runtime";
import {
	recordWebviewInputs,
	writeDesktopThirdPartyNotices,
} from "./scripts/third-party-notices";

/**
 * The desktop window loads the interface from inside the app binary. Paired
 * phones get it from the backend, which needs the files beside it on disk.
 */
const copyWebviewForPhones = async () => {
	const target = "src-tauri/bin/desktop-backend/webview";
	await rm(target, { recursive: true, force: true });
	await cp("webview/out", target, {
		recursive: true,
		filter: (path) => !path.endsWith(".map"),
	});
};

const main = async () => {
	await $`bun run build:runtime`;
	await $`next build`.cwd("webview");
	recordWebviewInputs();
	await copyWebviewForPhones();
	await writeDesktopThirdPartyNotices({
		targetTriple: await resolveTargetTriple(),
		allowMissingInputLists: false,
	});
};

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
