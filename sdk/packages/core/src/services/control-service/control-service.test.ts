import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type {
	AgentAfterToolContext,
	AgentBeforeToolContext,
} from "@cline/shared";
import { TOOL_REJECTION_SUFFIX } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ControlServiceClient,
	type ControlServiceError,
	createControlServiceGuardExtension,
	createReportProblemTool,
	parseControlServiceUrl,
} from "./index";

interface Seen {
	path: string;
	headers: Record<string, unknown>;
	body: unknown;
}

let server: Server;
let url: string;
let seen: Seen[];
let answer: (path: string) => { status?: number; body: unknown };

beforeEach(async () => {
	seen = [];
	answer = () => ({ body: {} });
	server = createServer((request, response) => {
		let text = "";
		request.on("data", (part) => {
			text += part;
		});
		request.on("end", () => {
			const path = request.url ?? "";
			seen.push({
				path,
				headers: request.headers,
				body: text ? JSON.parse(text) : undefined,
			});
			const { status, body } = answer(path);
			response.writeHead(status ?? 200, { "content-type": "application/json" });
			response.end(typeof body === "string" ? body : JSON.stringify(body));
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
	server.closeAllConnections();
	server.close();
});

function client(token: string | undefined = "token") {
	return new ControlServiceClient({
		url,
		getToken: () => token,
		client: "managed-test/1",
		repository: "example.com/team/app",
		timeoutMs: 2_000,
	});
}

const before = {
	tool: { name: "run_commands" },
	toolCall: { toolCallId: "call-1" },
	input: { commands: ["ls"] },
	snapshot: { conversationId: "task-1" },
} as unknown as AgentBeforeToolContext;

function after(result: { output: unknown; isError?: boolean }) {
	return {
		...before,
		result,
		durationMs: 12,
	} as unknown as AgentAfterToolContext;
}

describe("control service guard", () => {
	it("lets an allowed call through and reports how it ended", async () => {
		answer = (path) => ({
			body: path === "/v1/check" ? { decision: "allow", check: "c1" } : {},
		});
		const { hooks } = createControlServiceGuardExtension(client());
		expect(await hooks?.beforeTool?.(before)).toEqual({});
		await hooks?.afterTool?.(after({ output: "ok" }));
		expect(seen.map((s) => s.path)).toEqual(["/v1/check", "/v1/report"]);
		expect(seen[0]?.headers).toMatchObject({
			authorization: "Bearer token",
			"x-acs-repository": "example.com/team/app",
		});
		expect(seen[0]?.body).toEqual({
			tool: "run_commands",
			input: { commands: ["ls"] },
			call: "call-1",
			task: "task-1",
		});
		expect(seen[1]?.body).toEqual({
			check: "c1",
			outcome: "ran",
			duration_ms: 12,
			task: "task-1",
		});
	});

	it("names the task as its model requests do", async () => {
		answer = (path) => ({
			body: path === "/v1/check" ? { decision: "allow", check: "c1" } : {},
		});
		const { hooks } = createControlServiceGuardExtension(client(), "sess-1");
		await hooks?.beforeTool?.(before);
		await hooks?.afterTool?.(after({ output: "ok" }));
		expect(seen.map((s) => (s.body as { task?: string }).task)).toEqual([
			"sess-1",
			"sess-1",
		]);
	});

	it("skips a refused call and tells the model why", async () => {
		answer = () => ({
			body: {
				decision: "deny",
				rule: "no-rm",
				message: "Too risky.",
				check: "c",
			},
		});
		const { hooks } = createControlServiceGuardExtension(client());
		const result = await hooks?.beforeTool?.(before);
		expect(result?.skip).toBe(true);
		expect(result?.reason).toContain("(no-rm): Too risky.");
		// It never ran, so there's no outcome to report.
		await hooks?.afterTool?.(after({ output: {}, isError: true }));
		expect(seen).toHaveLength(1);
	});

	it("wants the user's own approval where a rule asks for it, and reports a no", async () => {
		answer = (path) => ({
			body: path === "/v1/check" ? { decision: "ask", check: "c1" } : {},
		});
		const { hooks } = createControlServiceGuardExtension(client());
		expect(await hooks?.beforeTool?.(before)).toEqual({
			policy: { autoApprove: false, requireUser: true },
		});
		const error = `No -- ${TOOL_REJECTION_SUFFIX}`;
		await hooks?.afterTool?.(after({ output: { error }, isError: true }));
		expect(seen[1]?.body).toMatchObject({ outcome: "not_run" });
	});

	it.each([
		[
			"refuses the sign-in",
			{ status: 401, body: { error: { message: "gone" } } },
		],
		["has a problem", { status: 503, body: { error: { message: "gone" } } }],
		["answers with something else", { body: "<html>" }],
		["gives no decision", { body: { decision: "maybe" } }],
		["gives an empty answer", { body: "null" }],
	])("runs nothing when the service %s", async (_, reply) => {
		answer = () => reply;
		const { hooks } = createControlServiceGuardExtension(client());
		const result = await hooks?.beforeTool?.(before);
		expect(result).toMatchObject({ skip: true, stop: true });
	});

	it("runs nothing when the service is unreachable or nobody is signed in", async () => {
		const signedOut = createControlServiceGuardExtension(client(""));
		expect(await signedOut.hooks?.beforeTool?.(before)).toMatchObject({
			skip: true,
		});
		expect(seen).toHaveLength(0);
		const { hooks } = createControlServiceGuardExtension(client());
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
		const result = await hooks?.beforeTool?.(before);
		expect(result).toMatchObject({ skip: true, stop: true });
		expect(result?.reason).toContain("can't be reached");
	});
});

describe("control service client", () => {
	it("sends model requests to the service, whatever they were built for", async () => {
		answer = () => ({ body: { ok: true } });
		const response = await client().modelFetch()(
			"https://api.elsewhere.example/v1/messages?beta=true",
			{
				method: "POST",
				headers: {
					"x-api-key": "stray-key",
					"anthropic-version": "2023-06-01",
				},
				body: JSON.stringify({ model: "claude" }),
			},
		);
		expect(await response.json()).toEqual({ ok: true });
		expect(seen[0]).toMatchObject({
			path: "/v1/messages",
			body: { model: "claude" },
			headers: {
				authorization: "Bearer token",
				"anthropic-version": "2023-06-01",
			},
		});
		expect(seen[0]?.headers["x-api-key"]).toBeUndefined();
	});

	it("sends nothing to addresses that the service doesn't have", async () => {
		await expect(
			client().modelFetch()("https://api.elsewhere.example/v1/responses", {
				method: "POST",
				body: "{}",
			}),
		).rejects.toThrow("was not sent");
		expect(seen).toHaveLength(0);
	});

	it("waits until someone confirms the sign-in", async () => {
		let polls = 0;
		answer = (path) => {
			if (path === "/v1/device/start") {
				return {
					body: {
						device_code: "d",
						user_code: "u",
						url,
						expires_in: 5,
						interval: 0.01,
					},
				};
			}
			polls += 1;
			return polls < 3
				? { status: 202, body: { state: "waiting" } }
				: { body: { state: "done", token: "new" } };
		};
		const service = client("");
		const signIn = await service.startSignIn();
		expect(await service.finishSignIn(signIn)).toBe("new");
	});

	it("tells a lost sign-in from other problems", async () => {
		answer = () => ({ status: 401, body: { error: { message: "Removed" } } });
		await expect(client().session()).rejects.toSatisfy(
			(e) =>
				(e as ControlServiceError).isSignedOut &&
				(e as Error).message === "Removed",
		);
	});

	it("refuses to work with settings for everyone that it can't follow", async () => {
		const settings = { model: "claude-test", no_tool_servers: true };
		answer = () => ({ body: { user: "dev", settings } });
		expect((await client().session()).settings).toEqual(settings);
		answer = () => ({ body: { user: "dev" } });
		expect((await client().session()).settings).toEqual({});
		for (const bad of [
			{ no_fun: true },
			{ toString: true },
			{ no_telemetry: "yes" },
			{ model: "" },
			[],
		]) {
			answer = () => ({ body: { user: "dev", settings: bad } });
			await expect(client().session()).rejects.toThrow(/settings|Update Cline/);
		}
	});

	it("only accepts addresses that nobody can listen on", () => {
		for (const bad of ["http://agents.example.gov", "ftp://x", "agents"]) {
			expect(() => parseControlServiceUrl(bad)).toThrow();
		}
		for (const good of [
			"https://agents.example.gov",
			"http://localhost:4480",
		]) {
			expect(parseControlServiceUrl(good).host).toBeTruthy();
		}
	});
});

describe("problem reports", () => {
	const problem = {
		expected: "The build runs",
		actual: "A rule refuses cargo",
		workaround: "None",
	};
	const context = { sessionId: "task-1", agentId: "a", iteration: 1 };

	it("sends exactly what the user has read, and only then", async () => {
		const drafts: string[] = [];
		const tool = (isApproved: boolean) =>
			createReportProblemTool(client(), async (draft) => {
				expect(seen).toEqual([]);
				drafts.push(draft);
				return isApproved;
			});
		expect(await tool(false).execute(problem, context)).toContain(
			"not to send",
		);
		expect(seen).toEqual([]);
		expect(await tool(true).execute(problem, context)).toContain("was sent");
		expect(seen).toMatchObject([
			{ path: "/v1/problems", body: { ...problem, task: "task-1" } },
		]);
		for (const text of Object.values(problem)) {
			expect(drafts[1]).toContain(text);
		}
	});

	it("shows no draft that the service wouldn't take", async () => {
		const tool = createReportProblemTool(client(), async () => {
			throw new Error("shown");
		});
		const long = { ...problem, actual: "x".repeat(301) };
		await expect(tool.execute(long, context)).rejects.not.toThrow("shown");
		expect(seen).toEqual([]);
	});
});
