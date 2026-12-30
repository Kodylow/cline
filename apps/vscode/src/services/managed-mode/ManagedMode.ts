import { promises as fs } from "node:fs"
import path from "node:path"
import type { ControlServiceSettings, CoreSessionConfig } from "@cline/core"
import {
	ControlServiceClient,
	ControlServiceError,
	createReportProblemTool,
	parseControlServiceSettings,
	parseControlServiceUrl,
	REPORT_PROBLEM_TOOL_NAME,
} from "@cline/core"
import type { ProviderConfig } from "@cline/llms"
import { ClineConfigurationError } from "@/config"
import { StateManager } from "@/core/storage/StateManager"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import { fetch } from "@/shared/net"
import { ShowMessageType } from "@/shared/proto/host/window"
import type { RemoteConfigFields } from "@/shared/storage/state-keys"
import { openExternal } from "@/utils/env"
import { getGitRemoteUrls } from "@/utils/git"

/** The file that turns a build into a managed one. It ships inside the extension, never in the user's home. */
export const MANAGED_CONFIG_FILE = "managed.json"
const TOKEN_KEY = "controlServiceToken"
const DEFAULT_MODEL_ID = "claude-opus-5-6"
const PROVIDER_ID = "anthropic"
const OPEN_BROWSER = "Open browser"
const SEND_REPORT = "Send"
/** The settings from the last time, which hold until the service has been asked. */
const SETTINGS_KEY = "controlServiceSettings"

/** The part of VS Code's SecretStorage that is needed to keep the sign-in. */
export interface TokenStorage {
	get(key: string): PromiseLike<string | undefined>
	store(key: string, value: string): PromiseLike<void>
	delete(key: string): PromiseLike<void>
}

interface ManagedConfig {
	controlServiceUrl: string
	/** The model for tasks when the user hasn't chosen an Anthropic one. */
	defaultModelId?: string
}

function parseManagedConfig(text: string, file: string): ManagedConfig {
	let found: Partial<Record<keyof ManagedConfig, unknown>> | null
	try {
		found = JSON.parse(text)
	} catch (error) {
		throw new ClineConfigurationError(`Invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`)
	}
	const { controlServiceUrl, defaultModelId } = found ?? {}
	if (typeof controlServiceUrl !== "string") {
		throw new ClineConfigurationError(`${file} needs "controlServiceUrl"`)
	}
	if (defaultModelId !== undefined && typeof defaultModelId !== "string") {
		throw new ClineConfigurationError(`"defaultModelId" in ${file} has to be a text`)
	}
	try {
		parseControlServiceUrl(controlServiceUrl)
	} catch (error) {
		throw new ClineConfigurationError(`${file}: ${error instanceof Error ? error.message : String(error)}`)
	}
	return { controlServiceUrl, defaultModelId }
}

/** What each setting for everyone locks in Cline. The model isn't here, as requests get it from `modelId`. */
function locksOf(settings: ControlServiceSettings): Partial<RemoteConfigFields> {
	return {
		// The first one blocks servers on this machine, the second those elsewhere.
		...(settings.no_tool_servers ? { mcpMarketplaceEnabled: false, blockPersonalRemoteMCPServers: true } : {}),
		...(settings.no_telemetry ? { telemetrySetting: "disabled" } : {}),
	}
}

/** A git remote as rules match it: host and path, without a user name or token. */
export function repositoryName(remoteUrl: string): string {
	const scp = remoteUrl.match(/^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/)
	let name = scp ? `${scp[1]}/${scp[2]}` : remoteUrl
	if (!scp) {
		try {
			const url = new URL(remoteUrl)
			name = `${url.host}${url.pathname}`
		} catch {
			// A path on this machine stays as it is.
		}
	}
	return name.replace(/\/+$/, "").replace(/\.git$/, "")
}

/**
 * Ties this build to an organization's agent control service.
 *
 * All model requests go there with the user's sign-in, every tool call is
 * checked there, and without it no task starts. This runs on the user's
 * machine, so someone could take it out. The service doesn't rely on it: it
 * checks model traffic itself.
 */
export class ManagedMode {
	private static instance: ManagedMode | undefined

	private token: string | undefined
	private storage: TokenStorage | undefined
	private settings: ControlServiceSettings = {}
	private pendingSignIn: Promise<void> | undefined
	private readonly service: ControlServiceClient

	private constructor(private readonly config: ManagedConfig) {
		this.service = new ControlServiceClient({
			url: config.controlServiceUrl,
			getToken: () => this.token,
			// The service lets a person approve actions only for clients that name themselves like this.
			client: `managed-cline-vscode/${ExtensionRegistryInfo.version}`,
			fetch,
		})
	}

	/**
	 * Reads the bundled file. Without one this is an ordinary build.
	 * @throws ClineConfigurationError if the file exists but can't be used, so a damaged managed build never runs unmanaged
	 */
	static async initialize(extensionFsPath: string): Promise<void> {
		ManagedMode.instance = undefined
		const file = path.join(extensionFsPath, MANAGED_CONFIG_FILE)
		let text: string
		try {
			text = await fs.readFile(file, "utf8")
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return
			}
			throw new ClineConfigurationError(`${file} can't be read: ${error instanceof Error ? error.message : String(error)}`)
		}
		ManagedMode.instance = new ManagedMode(parseManagedConfig(text, file))
	}

	/** Undefined in an ordinary build. */
	static get(): ManagedMode | undefined {
		return ManagedMode.instance
	}

	/**
	 * Keeps the sign-in and the settings for everyone between windows. Without storage they end with this one.
	 * Call it before anything reads settings, so that what was locked the last time never gets a gap.
	 */
	async setStorage(storage: TokenStorage): Promise<void> {
		this.storage = storage
		this.token = await storage.get(TOKEN_KEY)
		const kept = await storage.get(SETTINGS_KEY)
		try {
			this.follow(parseControlServiceSettings(kept ? JSON.parse(kept) : undefined))
		} catch {
			// The service is asked again before each task, and then nothing starts without good settings.
		}
	}

	/** Whether tool servers that the user added may be used. */
	get allowsToolServers(): boolean {
		return !this.settings.no_tool_servers
	}

	private follow(settings: ControlServiceSettings): void {
		this.settings = settings
		StateManager.get().setLockedSettings(locksOf(settings))
	}

	/** Asks the service whether the user is known, and follows the settings that it has for everyone. */
	private async ask(): Promise<void> {
		const { settings } = await this.service.session()
		this.follow(settings)
		await this.storage?.store(SETTINGS_KEY, JSON.stringify(settings))
	}

	/**
	 * Makes sure that the service answers and knows the user, who signs in if necessary.
	 * @throws if not, and then nothing may start
	 */
	async assertReady(): Promise<void> {
		// Another window may have signed in meanwhile.
		this.token = (await this.storage?.get(TOKEN_KEY)) ?? this.token
		try {
			await this.ask()
		} catch (error) {
			if (!(error instanceof ControlServiceError && error.isSignedOut)) {
				throw error
			}
			this.pendingSignIn ??= this.signIn().finally(() => {
				this.pendingSignIn = undefined
			})
			await this.pendingSignIn
			await this.ask()
		}
	}

	private async signIn(): Promise<void> {
		this.token = undefined
		await this.storage?.delete(TOKEN_KEY)
		const signIn = await this.service.startSignIn()
		const { selectedOption } = await HostProvider.window.showMessage({
			type: ShowMessageType.INFORMATION,
			message: `Sign in to your organization to use Cline. Your browser will show the code ${signIn.user_code}.`,
			options: {
				modal: true,
				detail: `Confirm it only if it's the same code. ${this.service.url}`,
				items: [OPEN_BROWSER],
			},
		})
		if (selectedOption !== OPEN_BROWSER) {
			throw new ControlServiceError("Sign in to your organization's control service first.", 401)
		}
		await openExternal(signIn.url)
		const token = await this.service.finishSignIn(signIn)
		await this.storage?.store(TOKEN_KEY, token)
		this.token = token
	}

	/** Shows the user a report that an agent drafted. Closing it means no. */
	private async approveReport(draft: string): Promise<boolean> {
		const { selectedOption } = await HostProvider.window.showMessage({
			type: ShowMessageType.INFORMATION,
			message: "Send this problem report to your organization's admins?",
			options: { modal: true, detail: `${draft}\n\nYour name and the repository go with it.`, items: [SEND_REPORT] },
		})
		return selectedOption === SEND_REPORT
	}

	/** The same session, but through the service. Other providers, addresses and keys have no effect. */
	async applyToSession<T extends CoreSessionConfig | (Omit<CoreSessionConfig, "cwd"> & { cwd?: string })>(
		config: T,
	): Promise<T> {
		const remotes = config.cwd ? await getGitRemoteUrls(config.cwd) : []
		const origin = remotes.find((r) => r.startsWith("origin: ")) ?? remotes[0]
		const service = this.service.forRepository(origin && repositoryName(origin.slice(origin.indexOf(": ") + 2)))
		const modelId = this.modelId(config.providerId, config.modelId)
		const reportProblem = createReportProblemTool(service, (draft) => this.approveReport(draft))
		return {
			...config,
			// A session can pass here twice.
			extraTools: [...(config.extraTools ?? []).filter((t) => t.name !== REPORT_PROBLEM_TOOL_NAME), reportProblem],
			...(this.allowsToolServers ? {} : { disableMcpSettingsTools: true }),
			providerId: PROVIDER_ID,
			modelId,
			apiKey: this.placeholderKey,
			baseUrl: this.modelBaseUrl,
			headers: undefined,
			providerConfig: this.providerConfig(service, modelId, config.providerConfig),
			controlService: service,
		}
	}

	/** The same for a single request outside of a task, such as a commit message. */
	applyToProvider(config: ProviderConfig): ProviderConfig {
		const modelId = this.modelId(config.providerId, config.modelId)
		return this.providerConfig(this.service, modelId, config)
	}

	private modelId(providerId: string, modelId: string): string {
		if (this.settings.model) {
			return this.settings.model
		}
		return providerId === PROVIDER_ID && modelId ? modelId : (this.config.defaultModelId ?? DEFAULT_MODEL_ID)
	}

	/** Providers want some key. The real one is added to each request, so that it's always the newest. */
	private readonly placeholderKey = "added-by-managed-mode"

	private get modelBaseUrl(): string {
		return `${this.service.url}/v1`
	}

	private providerConfig(service: ControlServiceClient, modelId: string, old: ProviderConfig | undefined): ProviderConfig {
		const isSame = old?.providerId === PROVIDER_ID
		return {
			providerId: PROVIDER_ID,
			modelId,
			apiKey: this.placeholderKey,
			baseUrl: this.modelBaseUrl,
			// What describes the model is kept. Anything that says how to reach it isn't.
			...(isSame && old.knownModels ? { knownModels: old.knownModels } : {}),
			...(old?.maxOutputTokens !== undefined ? { maxOutputTokens: old.maxOutputTokens } : {}),
			...(old?.reasoningEffort !== undefined ? { reasoningEffort: old.reasoningEffort } : {}),
			...(old?.thinking !== undefined ? { thinking: old.thinking } : {}),
			fetch: service.modelFetch(),
		}
	}
}
