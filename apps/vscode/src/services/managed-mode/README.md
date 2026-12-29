# Managed mode

A managed build of Cline works only through an organization's [agent control service](https://github.com/Kodylow/agent-control-service). Users sign in with their organization's account, all model requests go through the service, and every tool call is checked there before it runs. Without the service no task starts.

To make one, put `managed.json` into `apps/vscode/` before packaging:

```json
{
	"controlServiceUrl": "https://agents.example.gov",
	"defaultModelId": "claude-opus-5-6"
}
```

A build with a file that can't be used refuses to start. A build without one is ordinary Cline. The file isn't read from anywhere else, so it isn't a user setting.

Limits:

- Only VS Code. The CLI, the desktop app and cloud tasks don't have it. Cloud tasks are refused in managed builds.
- The settings still show other providers and keys. They have no effect on where requests go. An Anthropic model that the user chose is kept.
- Web search and image generation that the model provider runs itself are off, because the service can't check them. An agent file's own provider is ignored.
- A subagent can't ask for approval, so what needs it is refused there.
- It runs on the user's machine, so someone can remove it. The service then still checks all model traffic, but it no longer hears what ran.
