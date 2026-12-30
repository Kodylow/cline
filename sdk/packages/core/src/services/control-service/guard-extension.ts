/**
 * Control Service Guard Extension
 *
 * Asks the organization's control service about every tool call before it runs,
 * and reports how it ended. The runtime builder registers it after all other
 * extensions whenever a session has a control service: a hook that ran later
 * could change the input that was checked.
 *
 * It fails closed. Without a decision nothing runs, whether the service is
 * unreachable, refuses the sign-in or gives an answer that makes no sense.
 */

import {
	type AgentAfterToolContext,
	type AgentBeforeToolContext,
	type AgentBeforeToolResult,
	type AgentExtension,
	TOOL_REJECTION_SUFFIX,
} from "@cline/shared";
import type { ControlServiceClient, ControlServiceOutcome } from "./client";

export const CONTROL_SERVICE_GUARD_EXTENSION_NAME =
	"core.control-service-guard";

const LONGEST_ERROR = 500;

function outcomeOf(context: AgentAfterToolContext): {
	outcome: ControlServiceOutcome;
	error?: string;
} {
	if (!context.result.isError) {
		return { outcome: "ran" };
	}
	const output = context.result.output as { error?: unknown } | undefined;
	const error = typeof output?.error === "string" ? output.error : "";
	// The user said no, so it never started.
	const outcome = error.endsWith(TOOL_REJECTION_SUFFIX) ? "not_run" : "failed";
	return { outcome, error: error.slice(0, LONGEST_ERROR) };
}

/**
 * @param sessionId The task, by the same name that its model requests have, so
 * that the service sees both as one. It stays when a task is resumed, unlike
 * the conversation id.
 */
export function createControlServiceGuardExtension(
	service: Pick<ControlServiceClient, "check" | "report">,
	sessionId?: string,
): AgentExtension {
	const taskOf = (context: AgentBeforeToolContext | AgentAfterToolContext) =>
		sessionId || context.snapshot.conversationId;
	/** The checks whose outcome isn't reported yet, by tool call. */
	const open = new Map<string, string>();

	const beforeTool = async (
		context: AgentBeforeToolContext,
	): Promise<AgentBeforeToolResult> => {
		try {
			const { decision, rule, message, check } = await service.check({
				tool: context.tool.name,
				input: context.input,
				call: context.toolCall.toolCallId,
				task: taskOf(context),
			});
			if (decision === "deny") {
				return {
					skip: true,
					reason: `Your organization's rules don't allow this${rule ? ` (${rule})` : ""}: ${message ?? ""} Don't try to reach the same result in another way. Ask the user how to go on.`,
				};
			}
			open.set(context.toolCall.toolCallId, check);
			return decision === "ask"
				? { policy: { autoApprove: false, requireUser: true } }
				: {};
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			return {
				skip: true,
				stop: true,
				reason: `Nothing runs without your organization's control service. ${why}`,
			};
		}
	};

	const afterTool = async (context: AgentAfterToolContext) => {
		const check = open.get(context.toolCall.toolCallId);
		if (!check) {
			return undefined;
		}
		open.delete(context.toolCall.toolCallId);
		// The check itself is on record. If this doesn't arrive, the record shows
		// an allowed action without an outcome, and the next check fails anyway.
		await service
			.report({
				check,
				...outcomeOf(context),
				duration_ms: context.durationMs,
				task: taskOf(context),
			})
			.catch(() => undefined);
		return undefined;
	};

	return {
		name: CONTROL_SERVICE_GUARD_EXTENSION_NAME,
		manifest: { capabilities: ["hooks"] },
		hooks: { beforeTool, afterTool },
	};
}
