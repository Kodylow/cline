/**
 * Control Service Client
 *
 * Talks to an organization's agent control service: the hosted service that
 * model traffic goes through, and that decides which tool calls are allowed.
 * Every method throws a ControlServiceError when the service can't be reached
 * or refuses, so callers fail closed by default.
 */

/** What the service says about a tool call. */
export interface ControlServiceDecision {
	decision: "allow" | "ask" | "deny";
	/** The rule that decided. Absent when no rule matched. */
	rule?: string | null;
	/** Why, in words for the user and the model. */
	message?: string;
	/** Identifies this check when its outcome is reported. */
	check: string;
}

export interface ControlServiceSession {
	user: string;
	org: string;
	org_title: string;
	/** When the sign-in ends, in milliseconds since 1970. */
	expires_at: number;
	/** What admins set for everyone. */
	settings: ControlServiceSettings;
}

/** Settings that nobody can change here. What isn't set is up to the user. */
export interface ControlServiceSettings {
	/** The only model for tasks. */
	model?: string;
	/** Tool servers (MCP) that people add themselves are off. */
	no_tool_servers?: boolean;
	/** Cline's makers get no usage data. */
	no_telemetry?: boolean;
}

/** A problem in an agent's words. Its user reads it before it's sent. */
export interface ControlServiceProblem {
	expected: string;
	actual: string;
	workaround?: string;
	task?: string;
}

export type ControlServiceOutcome = "ran" | "failed" | "not_run";

/** A sign-in that waits for someone to confirm it in their browser. */
export interface ControlServiceSignIn {
	device_code: string;
	/** The code the user compares with the one in their browser. */
	user_code: string;
	/** The page where the user confirms. */
	url: string;
	/** Seconds until the sign-in is given up. */
	expires_in: number;
	/** Seconds to wait between polls. */
	interval: number;
}

export class ControlServiceError extends Error {
	constructor(
		message: string,
		/** The HTTP status, or undefined when there was no answer. */
		readonly status?: number,
	) {
		super(message);
		this.name = "ControlServiceError";
	}

	/** True when signing in again would help. */
	get isSignedOut(): boolean {
		return this.status === 401;
	}
}

export interface ControlServiceClientOptions {
	/** The service's address, such as https://agents.example.gov */
	url: string;
	/** The user's current sign-in. Read for every request, so it can change. */
	getToken: () => string | undefined;
	/** Identifies this client in the audit record, such as managed-cline-vscode/4.1.0 */
	client: string;
	/** Where the agent works, which rules can match. */
	repository?: string;
	fetch?: typeof globalThis.fetch;
	/** How long one request may take. */
	timeoutMs?: number;
}

/** Names the task that a model request belongs to, like `task` in checks. */
export const CONTROL_SERVICE_TASK_HEADER = "x-acs-task";

/** Says that an agent wrote the prompt of a model request, not a person. */
export const CONTROL_SERVICE_PROMPT_BY_HEADER = "x-acs-prompt-by";

/**
 * Marks a connection whose prompts no person writes, such as a subagent's.
 * Connections that don't lead to a control service stay as they are.
 */
export function withAgentPrompts<T>(connection: T): T {
	const headers = (
		connection as { headers?: Record<string, string> } | undefined
	)?.headers;
	if (!headers?.[CONTROL_SERVICE_TASK_HEADER]) {
		return connection;
	}
	return {
		...connection,
		headers: { ...headers, [CONTROL_SERVICE_PROMPT_BY_HEADER]: "agent" },
	};
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** The only model endpoints the service has. */
const MODEL_PATHS = ["/v1/messages/count_tokens", "/v1/messages"];

/**
 * Accepts an https:// address, or a plain http:// one on this machine.
 * Prompts and the sign-in must not cross a network unencrypted.
 */
export function parseControlServiceUrl(value: string): URL {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ControlServiceError(
			`The control service address isn't a URL: ${value}`,
		);
	}
	const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) {
		throw new ControlServiceError(
			`The control service address has to begin with https://: ${value}`,
		);
	}
	return url;
}

/** Every setting this client follows, with the type its value has. */
const SETTINGS: Record<keyof ControlServiceSettings, "string" | "boolean"> = {
	model: "string",
	no_tool_servers: "boolean",
	no_telemetry: "boolean",
};

/**
 * Reads the settings for everyone. A service without them sends none.
 * @throws for a setting that this client doesn't know. Going on without it
 * would break a rule that admins believe everyone follows.
 */
export function parseControlServiceSettings(
	value: unknown,
): ControlServiceSettings {
	const found = value ?? {};
	if (typeof found !== "object" || Array.isArray(found)) {
		throw new ControlServiceError(
			"The control service gave settings that can't be read.",
		);
	}
	for (const [name, setting] of Object.entries(found)) {
		const type = Object.hasOwn(SETTINGS, name)
			? SETTINGS[name as keyof ControlServiceSettings]
			: undefined;
		if (!type || typeof setting !== type || setting === "") {
			throw new ControlServiceError(
				`Your organization has set "${name}" for everyone, and this version of Cline can't follow it. Update Cline.`,
			);
		}
	}
	return found;
}

export class ControlServiceClient {
	readonly url: string;

	constructor(private readonly options: ControlServiceClientOptions) {
		const url = parseControlServiceUrl(options.url);
		this.url = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
	}

	/** A copy for an agent that works elsewhere. */
	forRepository(repository: string | undefined): ControlServiceClient {
		return new ControlServiceClient({ ...this.options, repository });
	}

	/** Throws unless the service answers and accepts the sign-in. */
	async session(): Promise<ControlServiceSession> {
		const found = await this.request<ControlServiceSession>(
			"GET",
			"/v1/session",
		);
		return { ...found, settings: parseControlServiceSettings(found?.settings) };
	}

	/** Tells admins about a problem. Only call it with a text that the user has approved. */
	async tellProblem(problem: ControlServiceProblem): Promise<void> {
		await this.request("POST", "/v1/problems", problem);
	}

	/** Asks whether a tool call may go ahead. */
	async check(call: {
		tool: string;
		input: unknown;
		call?: string;
		task?: string;
	}): Promise<ControlServiceDecision> {
		const found = await this.request<ControlServiceDecision>(
			"POST",
			"/v1/check",
			// A missing input would drop out of the JSON.
			{ ...call, input: call.input ?? null },
		);
		if (!["allow", "ask", "deny"].includes(found?.decision)) {
			throw new ControlServiceError(
				"The control service gave an answer that isn't a decision.",
			);
		}
		return found;
	}

	/** Reports how a checked tool call ended. */
	async report(outcome: {
		check: string;
		outcome: ControlServiceOutcome;
		duration_ms?: number;
		error?: string;
		task?: string;
	}): Promise<void> {
		await this.request("POST", "/v1/report", outcome);
	}

	startSignIn(): Promise<ControlServiceSignIn> {
		return this.request<ControlServiceSignIn>(
			"POST",
			"/v1/device/start",
			{ client: this.options.client },
			{ signedIn: false },
		);
	}

	/** Waits until someone confirms the sign-in, and gives the token. */
	async finishSignIn(
		signIn: ControlServiceSignIn,
		signal?: AbortSignal,
	): Promise<string> {
		const deadline = Date.now() + signIn.expires_in * 1000;
		while (Date.now() < deadline) {
			await wait(signIn.interval * 1000, signal);
			const found = await this.request<{ state: string; token?: string }>(
				"POST",
				"/v1/device/token",
				{ device_code: signIn.device_code },
				{ signedIn: false },
			);
			if (found.state === "done" && found.token) {
				return found.token;
			}
		}
		throw new ControlServiceError("The sign-in took too long. Try again.");
	}

	/**
	 * A fetch for model requests. Whatever address and key the request was built
	 * with, it goes to the control service with the user's sign-in, so no
	 * provider setting can lead around the service.
	 */
	modelFetch(): typeof globalThis.fetch {
		const send = async (
			input: Parameters<typeof fetch>[0],
			init?: RequestInit,
		): Promise<Response> => {
			const request = new Request(input, init);
			const { pathname } = new URL(request.url);
			const path = MODEL_PATHS.find((p) => pathname.endsWith(p));
			if (!path) {
				throw new ControlServiceError(
					`The control service has no ${pathname}, so the request was not sent.`,
				);
			}
			const headers = new Headers(request.headers);
			for (const name of ["authorization", "x-api-key", "cookie"]) {
				headers.delete(name);
			}
			for (const [name, value] of Object.entries(this.headers())) {
				headers.set(name, value);
			}
			return await (this.options.fetch ?? globalThis.fetch)(
				`${this.url}${path}`,
				{
					method: "POST",
					headers,
					body: await request.text(),
					signal: request.signal,
					redirect: "error",
				},
			);
		};
		return send as typeof globalThis.fetch;
	}

	/** Who sends a request, and from where. */
	private headers(): Record<string, string> {
		const token = this.options.getToken();
		if (!token) {
			throw new ControlServiceError("You aren't signed in.", 401);
		}
		const repository = this.options.repository?.replace(/[^\x20-\x7e]/g, "");
		return {
			authorization: `Bearer ${token}`,
			...(repository ? { "x-acs-repository": repository } : {}),
		};
	}

	private async request<T>(
		method: "GET" | "POST",
		path: string,
		body?: unknown,
		{ signedIn }: { signedIn: boolean } = { signedIn: true },
	): Promise<T> {
		const headers = {
			"content-type": "application/json",
			"user-agent": this.options.client,
			...(signedIn ? this.headers() : {}),
		};
		let status: number;
		let text: string;
		try {
			const response = await (this.options.fetch ?? globalThis.fetch)(
				`${this.url}${path}`,
				{
					method,
					headers,
					body: body === undefined ? undefined : JSON.stringify(body),
					signal: AbortSignal.timeout(
						this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
					),
					redirect: "error",
				},
			);
			status = response.status;
			text = await response.text();
		} catch {
			throw new ControlServiceError(
				`Your organization's control service (${this.url}) can't be reached.`,
			);
		}
		let found: unknown;
		try {
			found = JSON.parse(text);
		} catch {
			throw new ControlServiceError(
				`The control service gave an answer that can't be read (HTTP ${status}).`,
				status,
			);
		}
		if (status < 200 || status > 299) {
			const said = (found as { error?: { message?: unknown } } | null)?.error
				?.message;
			throw new ControlServiceError(
				typeof said === "string"
					? said
					: `The control service refused (HTTP ${status}).`,
				status,
			);
		}
		return found as T;
	}
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const stop = () => {
			clearTimeout(timer);
			reject(new ControlServiceError("The sign-in was cancelled."));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", stop);
			resolve();
		}, ms);
		if (signal?.aborted) {
			stop();
		} else {
			signal?.addEventListener("abort", stop, { once: true });
		}
	});
}
