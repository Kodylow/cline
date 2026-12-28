import { ProviderSettingsManager } from "@cline/core";
import { isChatWorkspacePath } from "@cline/shared";
import type { SidecarContext } from "../types";
import { LOCAL_ENVIRONMENT_ID } from "../types";
import type { PhoneStartingPoint } from "./bootstrap";

const RECENT_SESSION_LIMIT = 20;

/**
 * The provider, model and project of the computer's latest sessions. The
 * desktop window keeps its own choices in browser storage, which the phone
 * cannot see.
 */
export async function readPhoneStartingPoint(
	ctx: SidecarContext,
): Promise<PhoneStartingPoint> {
	await ctx.hubStartup?.waitUntilSettled();
	const sessions =
		(await ctx.runtimeBindings
			.get(LOCAL_ENVIRONMENT_ID)
			?.sessionManager.list(RECENT_SESSION_LIMIT, { hydrate: false })) ?? [];
	const withModel = sessions.find(
		(session) => session.provider && session.model,
	);
	const saved = withModel
		? undefined
		: new ProviderSettingsManager().getLastUsedProviderSettings();
	const workspace = sessions
		.map((session) => session.workspaceRoot || session.cwd)
		.find((path) => path && !isChatWorkspacePath(path));
	return {
		provider: withModel?.provider ?? saved?.provider,
		model: withModel?.model ?? saved?.model,
		workspace,
	};
}
