/**
 * What a paired phone may ask the desktop backend to do. Anything not listed
 * is refused, so a new desktop command stays desktop-only until someone
 * decides otherwise.
 *
 * A paired phone can start agent sessions and approve their tools, so this is
 * not a sandbox. It keeps the phone to working in sessions: it cannot read or
 * change credentials, pair or revoke devices, change app settings, or open
 * things on the computer's own screen.
 */
const PHONE_COMMANDS: ReadonlySet<string> = new Set([
	// App state
	"get_process_context",
	"get_feature_flags",
	"get_keybindings",
	"list_remote_environments",
	"retry_hub",
	// Sessions
	"chat_session_command",
	"proceed_while_running",
	"list_chat_sessions",
	"list_cli_sessions",
	"list_discovered_sessions",
	"get_discovered_session",
	"search_sessions",
	"read_session_messages",
	"read_session_hooks",
	"list_session_agents",
	"update_chat_session_title",
	"update_chat_session_metadata",
	"delete_chat_session",
	"delete_cli_session",
	"poll_tool_approvals",
	"respond_tool_approval",
	"poll_ask_questions",
	"respond_ask_question",
	// Workspace and source control
	"validate_workspace_directory",
	"is_workspace_trusted",
	"trust_workspace",
	"list_workspace_directories",
	"search_workspace_files",
	"list_project_entries",
	"read_project_file",
	"get_session_changes",
	"read_session_change",
	"get_source_control_state",
	"get_git_file_diff",
	"get_commit_details",
	"run_source_control_action",
	"get_git_branch",
	"list_git_branches",
	"checkout_git_branch",
	"create_git_worktree",
	"remove_git_worktree",
	"get_pull_request_status",
	// Composer
	"list_provider_catalog",
	"list_provider_models",
	"list_cline_recommended_models",
	"list_user_instruction_configs",
	"list_plugin_commands",
]);

export function isPhoneCommandAllowed(
	command: string,
	args?: Record<string, unknown>,
): boolean {
	if (command === "chat_session_command") {
		// Moving a session to Cline Cloud uses the computer's Cline account.
		const request = (args?.request ?? args) as { action?: unknown } | undefined;
		if (request?.action === "handoff") return false;
	}
	return PHONE_COMMANDS.has(command);
}

/** Provider fields the model picker reads. Settings values are left out. */
const PHONE_PROVIDER_FIELDS = [
	"id",
	"name",
	"models",
	"color",
	"letter",
	"enabled",
	"configured",
	"defaultModelId",
	"capabilities",
	"modelList",
	"modelTools",
	"oauthAccessTokenPresent",
] as const;

/** Removes credentials from results the phone is allowed to request. */
export function redactForPhone(command: string, result: unknown): unknown {
	if (command !== "list_provider_catalog") return result;
	const providers = (result as { providers?: unknown } | null)?.providers;
	return {
		settingsPath: "",
		providers: Array.isArray(providers)
			? providers.map((provider: Record<string, unknown>) =>
					Object.fromEntries(
						PHONE_PROVIDER_FIELDS.filter((key) => key in provider).map(
							(key) => [key, provider[key]],
						),
					),
				)
			: [],
	};
}

/** Backend events that only concern the computer's own window. */
const DESKTOP_ONLY_EVENTS: ReadonlySet<string> = new Set([
	"phone_access_changed",
	"hub_build_mismatch",
	"desktop_debug_log",
]);

export function isPhoneEventAllowed(name: string): boolean {
	return !DESKTOP_ONLY_EVENTS.has(name);
}
