/**
 * Problem Report Tool
 *
 * Lets an agent draft a report about something that got in its way. Nothing is
 * sent until the user has read the exact text and approved it, whatever else
 * is approved automatically.
 */

import { type AgentTool, createTool } from "@cline/shared";
import { z } from "zod";
import type { ControlServiceClient, ControlServiceProblem } from "./client";

export const REPORT_PROBLEM_TOOL_NAME = "report_problem";

/** The most characters that the service takes for each text. */
const LONGEST = 300;
/** People don't answer at once. */
const PATIENCE_MS = 10 * 60_000;

const text = (about: string) =>
	z.string().trim().min(1).max(LONGEST).describe(about);

const inputSchema = z.object({
	expected: text("What should have happened, in a sentence or two."),
	actual: text("What happened instead, in a sentence or two."),
	workaround: text("What you did about it.").optional(),
});

/** The draft as the user reads it: everything that would be sent. */
function draftOf({ expected, actual, workaround }: ControlServiceProblem) {
	return [
		`What happened: ${actual}`,
		`Expected: ${expected}`,
		...(workaround ? [`Workaround: ${workaround}`] : []),
	].join("\n\n");
}

/** @param approve Shows the user the draft, and tells whether it may be sent. */
export function createReportProblemTool(
	service: Pick<ControlServiceClient, "tellProblem">,
	approve: (draft: string) => Promise<boolean>,
): AgentTool {
	return createTool({
		name: REPORT_PROBLEM_TOOL_NAME,
		description:
			"Drafts a problem report for the admins of the user's organization. Use it when one of your tools, Cline itself or a rule of the organization got in the way of the task, not for bugs in the user's code. The user reads the draft and decides whether it's sent. Report each problem once. Leave out code, file contents, secrets and names of people.",
		inputSchema,
		timeoutMs: PATIENCE_MS,
		retryable: false,
		execute: async (input, context) => {
			const problem = inputSchema.parse(input);
			if (!(await approve(draftOf(problem)))) {
				return "The user chose not to send it. Don't ask again about this problem.";
			}
			await service.tellProblem({
				...problem,
				task: context.sessionId ?? context.conversationId,
			});
			return "The report was sent to the organization's admins.";
		},
	}) as AgentTool;
}
