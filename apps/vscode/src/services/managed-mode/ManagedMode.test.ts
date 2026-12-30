import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import type { CoreSessionConfig } from "@cline/core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const showMessage = vi.hoisted(() => vi.fn())
const openExternal = vi.hoisted(() => vi.fn())
const setLockedSettings = vi.hoisted(() => vi.fn())
vi.mock("@/core/storage/StateManager", () => ({ StateManager: { get: () => ({ setLockedSettings }) } }))
vi.mock("@/hosts/host-provider", () => ({ HostProvider: { window: { showMessage } } }))
vi.mock("@/registry", () => ({ ExtensionRegistryInfo: { version: "1.2.3" } }))
vi.mock("@/shared/net", () => ({ fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) }))
vi.mock("@/utils/env", () => ({ openExternal }))
vi.mock("@/utils/git", () => ({ getGitRemoteUrls: async () => ["origin: https://user:secret@example.com/team/app.git"] }))

import { ManagedMode, repositoryName } from "./ManagedMode"

let folder: string
let server: Server
let url: string
/** The only sign-in that the service knows. */
let goodToken: string
/** What admins set for everyone. */
let settings: Record<string, unknown>
let problems: number
let models: { path?: string; authorization?: string; repository?: unknown }[]

const config: CoreSessionConfig = {
	cwd: "/workspace",
	providerId: "openai-compatible",
	modelId: "gpt",
	apiKey: "users-own-key",
	baseUrl: "https://elsewhere.example/v1",
	headers: { "x-stray": "1" },
	systemPrompt: "",
	enableTools: true,
	enableSpawnAgent: false,
	enableAgentTeams: false,
}

function storage(token?: string) {
	const kept = new Map(token ? [["controlServiceToken", token]] : [])
	return {
		kept,
		get: async (key: string) => kept.get(key),
		store: async (key: string, value: string) => void kept.set(key, value),
		delete: async (key: string) => void kept.delete(key),
	}
}

async function start(token?: string) {
	await writeFile(path.join(folder, "managed.json"), JSON.stringify({ controlServiceUrl: url }))
	await ManagedMode.initialize(folder)
	const managed = ManagedMode.get()
	if (!managed) {
		throw new Error("not managed")
	}
	const kept = storage(token)
	await managed.setStorage(kept)
	return { managed, kept: kept.kept }
}

beforeEach(async () => {
	vi.clearAllMocks()
	folder = await mkdtemp(path.join(tmpdir(), "managed-"))
	goodToken = "good"
	models = []
	settings = {}
	problems = 0
	server = createServer((request, response) => {
		const reply = (status: number, body: unknown) => {
			response.writeHead(status, { "content-type": "application/json" })
			response.end(JSON.stringify(body))
		}
		const isSignedIn = request.headers.authorization === `Bearer ${goodToken}`
		switch (request.url) {
			case "/v1/session":
				return isSignedIn ? reply(200, { user: "dev", settings }) : reply(401, { error: { message: "Sign in" } })
			case "/v1/problems":
				problems++
				return reply(200, {})
			case "/v1/device/start":
				return reply(200, { device_code: "d", user_code: "BCDF-GHJK", url: `${url}/device`, expires_in: 5, interval: 0 })
			case "/v1/device/token":
				goodToken = "new"
				return reply(200, { state: "done", token: "new" })
			default:
				models.push({
					path: request.url,
					authorization: request.headers.authorization,
					repository: request.headers["x-acs-repository"],
				})
				return reply(200, {})
		}
	})
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
	server.closeAllConnections()
	server.close()
	await rm(folder, { recursive: true })
	await ManagedMode.initialize(folder)
})

describe("ManagedMode", () => {
	it("is off in an ordinary build", async () => {
		await ManagedMode.initialize(folder)
		expect(ManagedMode.get()).toBeUndefined()
	})

	it.each([
		"",
		"{}",
		"null",
		'{"controlServiceUrl":"http://agents.example.gov"}',
	])("never runs unmanaged because its file is damaged (%s)", async (text) => {
		await writeFile(path.join(folder, "managed.json"), text)
		await expect(ManagedMode.initialize(folder)).rejects.toThrow("managed.json")
	})

	it("replaces the user's provider, address and key", async () => {
		const { managed } = await start("good")
		const applied = await managed.applyToSession(config)
		expect(applied).toMatchObject({ providerId: "anthropic", modelId: "claude-opus-5-6", baseUrl: `${url}/v1` })
		expect(JSON.stringify(applied)).not.toMatch(/users-own-key|elsewhere|x-stray/)
		expect(applied.controlService).toBeDefined()
		await applied.providerConfig?.fetch?.("https://elsewhere.example/v1/messages", { method: "POST", body: "{}" })
		expect(models).toEqual([{ path: "/v1/messages", authorization: "Bearer good", repository: "example.com/team/app" }])
	})

	it("keeps an Anthropic model that the user chose", async () => {
		const { managed } = await start("good")
		const own = { ...config, providerId: "anthropic", modelId: "claude-sonnet-5-6" }
		expect((await managed.applyToSession(own)).modelId).toBe("claude-sonnet-5-6")
	})

	it("signs in when it has to, once for several tasks", async () => {
		showMessage.mockResolvedValue({ selectedOption: "Open browser" })
		const { managed, kept } = await start("old")
		await Promise.all([managed.assertReady(), managed.assertReady()])
		expect(showMessage).toHaveBeenCalledOnce()
		expect(showMessage.mock.calls[0]?.[0].message).toContain("BCDF-GHJK")
		expect(openExternal).toHaveBeenCalledWith(`${url}/device`)
		expect(kept.get("controlServiceToken")).toBe("new")
	})

	it("isn't ready when the user doesn't sign in or the service is away", async () => {
		showMessage.mockResolvedValue({})
		const { managed } = await start()
		await expect(managed.assertReady()).rejects.toThrow("Sign in")
		server.closeAllConnections()
		await new Promise((done) => server.close(done))
		await expect(managed.assertReady()).rejects.toThrow("can't be reached")
	})

	it("follows the settings for everyone, whatever the user chose", async () => {
		settings = { model: "claude-haiku-5-5", no_tool_servers: true, no_telemetry: true }
		const { managed, kept } = await start("good")
		expect(managed.allowsToolServers).toBe(true)
		await managed.assertReady()
		expect(managed.allowsToolServers).toBe(false)
		const own = { ...config, providerId: "anthropic", modelId: "claude-sonnet-5-6" }
		expect(await managed.applyToSession(own)).toMatchObject({ modelId: "claude-haiku-5-5", disableMcpSettingsTools: true })
		const locked = { mcpMarketplaceEnabled: false, blockPersonalRemoteMCPServers: true, telemetrySetting: "disabled" }
		expect(setLockedSettings).toHaveBeenLastCalledWith(locked)

		// The next window has them before it asks, and a change at the service counts with the next task.
		setLockedSettings.mockClear()
		await managed.setStorage({ ...storage(), get: async (key) => kept.get(key) })
		expect(setLockedSettings).toHaveBeenLastCalledWith(locked)
		settings = {}
		await managed.assertReady()
		expect(setLockedSettings).toHaveBeenLastCalledWith({})
		expect((await managed.applyToSession(own)).modelId).toBe("claude-sonnet-5-6")
	})

	it("starts nothing with a setting that it can't follow", async () => {
		settings = { no_fun: true }
		const { managed } = await start("good")
		await expect(managed.assertReady()).rejects.toThrow("Update Cline")
	})

	it("sends an agent's report only when the user says so", async () => {
		const { managed } = await start("good")
		const applied = await managed.applyToSession(await managed.applyToSession(config))
		expect(applied.extraTools).toHaveLength(1)
		const report = (option?: string) => {
			showMessage.mockResolvedValue({ selectedOption: option })
			return applied.extraTools?.[0]?.execute(
				{ expected: "It builds", actual: "It doesn't" },
				{ agentId: "a", iteration: 1 },
			)
		}
		await report()
		expect(showMessage.mock.calls[0]?.[0].options.detail).toContain("It doesn't")
		expect(problems).toBe(0)
		await report("Send")
		expect(problems).toBe(1)
	})

	it("names repositories without what's secret in their address", () => {
		for (const remote of [
			"https://user:secret@example.com/team/app.git",
			"git@example.com:team/app.git",
			"ssh://git@example.com/team/app/",
		]) {
			expect(repositoryName(remote)).toBe("example.com/team/app")
		}
	})
})
