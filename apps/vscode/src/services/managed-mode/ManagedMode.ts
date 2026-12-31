import { promises as fs } from "node:fs"
import path from "node:path"
import type { CoreSessionConfig } from "@cline/core"
import { ControlServiceClient, ControlServiceError, parseControlServiceUrl } from "@cline/core"
import type { ProviderConfig } from "@cline/llms"
import { ClineConfigurationError } from "@/config"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import { fetch } from "@/shared/net"
import { ShowMessageType } from "@/shared/proto/host/window"
import { openExternal } from "@/utils/env"
import { getGitRemoteUrls } from "@/utils/git"

/** The file that turns a build into a managed one. It ships inside the extension, never in the user's home. */
export const MANAGED_CONFIG_FILE = "managed.json"
const TOKEN_KEY = "controlServiceToken"
const DEFAULT_MODEL_ID = "claude-opus-5-6"
const PROVIDER_ID = "anthropic"
const OPEN_BROWSER = "Open browser"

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

	/** Keeps the sign-in between windows. Without storage it ends with this one. */
	async setStorage(storage: TokenStorage): Promise<void> {
		this.storage = storage
		this.token = await storage.get(TOKEN_KEY)
	}

	/**
	 * Makes sure that the service answers and knows the user, who signs in if necessary.
	 * @throws if not, and then nothing may start
	 */
	async assertReady(): Promise<void> {
		// Another window may have signed in meanwhile.
		this.token = (await this.storage?.get(TOKEN_KEY)) ?? this.token
		try {
			await this.service.session()
		} catch (error) {
			if (!(error instanceof ControlServiceError && error.isSignedOut)) {
				throw error
			}
			this.pendingSignIn ??= this.signIn().finally(() => {
				this.pendingSignIn = undefined
			})
			await this.pendingSignIn
			await this.service.session()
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

	/** The same session, but through the service. Other providers, addresses and keys have no effect. */
	async applyToSession<T extends CoreSessionConfig | (Omit<CoreSessionConfig, "cwd"> & { cwd?: string })>(
		config: T,
	): Promise<T> {
		const remotes = config.cwd ? await getGitRemoteUrls(config.cwd) : []
		const origin = remotes.find((r) => r.startsWith("origin: ")) ?? remotes[0]
		const service = this.service.forRepository(origin && repositoryName(origin.slice(origin.indexOf(": ") + 2)))
		const modelId = this.modelId(config.providerId, config.modelId)
		return {
			...config,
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
