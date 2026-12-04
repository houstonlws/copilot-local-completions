# Copilot Local Completions

Makes Copilot inline completions work while signed out of GitHub by patching the Copilot Chat bundle
and routing its completion requests through a local proxy to an OpenAI-compatible backend
(llama.cpp, Ollama, LM Studio, vLLM...). The backend must support `/v1/completions` with `suffix` for fill-in-the-middle.

## Use

1. `npm install && npm run build`, then press F5 (or package it and install the VSIX).
2. Set `localCompletions.backendUrl` and `localCompletions.model`; optionally run **Local Completions: Set Backend API Key**.
3. Set `localCompletions.enabled` to `true`.
4. Run **Local Completions: Apply Copilot Patch** (uses `pkexec` when the bundle is root-owned), then reload the window.

Only inline completions are rerouted. Chat, agent mode and next edit suggestions still need GitHub.

## After a VS Code update

The update replaces the bundle, which removes the patch. On the next launch the extension detects this and offers to
reapply it. To do it automatically right after `apt upgrade`, see `bin/apt-hook.example`.
If the bundle layout changed, the patcher refuses to touch it and says which anchor failed.

## CLI

```
node bin/patch.mjs status|apply|revert [--path <extension dir or extension.js>] [--no-elevate]
```

## Tests

`npm test` (includes a round trip on a temp copy of the installed bundle).
