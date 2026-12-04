import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
	applyToFile,
	BUNDLE_RELATIVE_PATH,
	ElevationError,
	FileStatus,
	getFileStatus,
	revertFile,
} from './patcher';
import { LocalProxy } from './proxy';

const SECRET_KEY = 'localCompletions.apiKey';
const STATE_PORT = 'lastPort';
const STATE_WAS_PATCHED = 'wasPatched';

let output: vscode.OutputChannel;
let apiKey: string | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	output = vscode.window.createOutputChannel('Local Completions');
	context.subscriptions.push(output);

	apiKey = await context.secrets.get(SECRET_KEY);

	const proxy = new LocalProxy(() => {
		const cfg = vscode.workspace.getConfiguration('localCompletions');
		return {
			backendUrl: cfg.get<string>('backendUrl', 'http://127.0.0.1:8080/v1'),
			model: cfg.get<string>('model', ''),
			apiKey,
		};
	}, msg => output.appendLine(msg));
	context.subscriptions.push({ dispose: () => void proxy.stop() });

	const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
	statusItem.command = 'localCompletions.showStatus';
	context.subscriptions.push(statusItem);

	const refreshStatusItem = (status: FileStatus | undefined): void => {
		const enabled = vscode.workspace.getConfiguration('localCompletions').get<boolean>('enabled', false);
		if (!enabled) {
			statusItem.hide();
			return;
		}
		if (status?.state === 'patched') {
			statusItem.text = '$(zap) Local completions';
			statusItem.tooltip = `Proxy: ${proxy.url ?? 'not running'}`;
			statusItem.backgroundColor = undefined;
		} else {
			statusItem.text = '$(warning) Local completions: patch missing';
			statusItem.tooltip = status ? status.detail : 'Copilot Chat bundle not found';
			statusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		}
		statusItem.show();
	};

	const syncProxy = async (): Promise<void> => {
		const cfg = vscode.workspace.getConfiguration('localCompletions');
		const enabled = cfg.get<boolean>('enabled', false);
		let url = '';
		if (enabled) {
			const configured = cfg.get<number>('proxyPort', 0);
			const preferred = configured || context.globalState.get<number>(STATE_PORT, 0);
			try {
				url = await proxy.start(preferred);
			} catch (err) {
				if (configured) {
					vscode.window.showErrorMessage(`Local Completions: cannot listen on port ${configured}: ${errMsg(err)}`);
				} else {
					url = await proxy.start(0);
				}
			}
			const port = Number(new URL(url).port);
			if (!configured) {
				await context.globalState.update(STATE_PORT, port);
			}
			output.appendLine(`proxy listening on ${url}`);
		} else {
			await proxy.stop();
		}
		if (cfg.get<string>('proxyUrl', '') !== url) {
			await cfg.update('proxyUrl', url, vscode.ConfigurationTarget.Global);
			await refreshCopilotToken();
		}
	};

	const checkPatch = async (opts: { prompt: boolean }): Promise<FileStatus | undefined> => {
		const file = findBundle();
		if (!file) {
			output.appendLine('Copilot Chat bundle not found');
			refreshStatusItem(undefined);
			return undefined;
		}
		const status = getFileStatus(file);
		output.appendLine(`patch status: ${status.state} (${status.detail}) ${file}`);
		if (status.state === 'patched') {
			await context.globalState.update(STATE_WAS_PATCHED, true);
		}
		refreshStatusItem(status);

		const cfg = vscode.workspace.getConfiguration('localCompletions');
		const wanted = cfg.get<boolean>('enabled', false) || context.globalState.get<boolean>(STATE_WAS_PATCHED, false);
		if (opts.prompt && wanted && cfg.get<boolean>('reapplyPrompt', true)) {
			if (status.state === 'patchable' || status.state === 'outdated') {
				const choice = await vscode.window.showInformationMessage(
					'Copilot Chat was updated and the local completions patch is missing. Reapply it?',
					'Reapply', 'Not now');
				if (choice === 'Reapply') {
					await applyPatch();
				}
			} else if (status.state === 'unsupported') {
				vscode.window.showWarningMessage(
					`Local Completions cannot patch this Copilot Chat version: ${status.detail}. The extension needs an update.`);
			}
		}
		return status;
	};

	const applyPatch = async (): Promise<void> => {
		const file = findBundle();
		if (!file) {
			vscode.window.showErrorMessage('Local Completions: Copilot Chat bundle not found.');
			return;
		}
		try {
			const changed = await applyToFile(file);
			await context.globalState.update(STATE_WAS_PATCHED, true);
			output.appendLine(changed ? `patched ${file}` : `already patched ${file}`);
			const choice = await vscode.window.showInformationMessage(
				changed ? 'Copilot patch applied. Reload the window to activate it.' : 'Copilot is already patched.',
				...(changed ? ['Reload Window'] : []));
			if (choice === 'Reload Window') {
				await vscode.commands.executeCommand('workbench.action.reloadWindow');
			}
		} catch (err) {
			await reportFailure('apply', err);
		}
		await checkPatch({ prompt: false });
	};

	const revertPatch = async (): Promise<void> => {
		const file = findBundle();
		if (!file) {
			return;
		}
		try {
			const changed = await revertFile(file);
			await context.globalState.update(STATE_WAS_PATCHED, false);
			output.appendLine(changed ? `reverted ${file}` : `nothing to revert in ${file}`);
			const choice = await vscode.window.showInformationMessage(
				changed ? 'Copilot patch removed. Reload the window to finish.' : 'Copilot was not patched.',
				...(changed ? ['Reload Window'] : []));
			if (choice === 'Reload Window') {
				await vscode.commands.executeCommand('workbench.action.reloadWindow');
			}
		} catch (err) {
			await reportFailure('revert', err);
		}
		await checkPatch({ prompt: false });
	};

	context.subscriptions.push(
		vscode.commands.registerCommand('localCompletions.applyPatch', applyPatch),
		vscode.commands.registerCommand('localCompletions.revertPatch', revertPatch),
		vscode.commands.registerCommand('localCompletions.showStatus', async () => {
			const status = await checkPatch({ prompt: false });
			const lines = [
				`Patch: ${status ? `${status.state} (${status.detail})` : 'Copilot Chat bundle not found'}`,
				`Enabled: ${vscode.workspace.getConfiguration('localCompletions').get('enabled')}`,
				`Proxy: ${proxy.url ?? 'not running'}`,
			];
			output.appendLine(lines.join('\n'));
			output.show(true);
			vscode.window.showInformationMessage(lines.join(' | '));
		}),
		vscode.commands.registerCommand('localCompletions.setApiKey', async () => {
			const value = await vscode.window.showInputBox({
				prompt: 'API key for the local backend (leave empty to clear)',
				password: true,
				ignoreFocusOut: true,
			});
			if (value === undefined) {
				return;
			}
			if (value) {
				await context.secrets.store(SECRET_KEY, value);
			} else {
				await context.secrets.delete(SECRET_KEY);
			}
			apiKey = value || undefined;
		}),
		context.secrets.onDidChange(async e => {
			if (e.key === SECRET_KEY) {
				apiKey = await context.secrets.get(SECRET_KEY);
			}
		}),
		vscode.workspace.onDidChangeConfiguration(async e => {
			if (e.affectsConfiguration('localCompletions.enabled') || e.affectsConfiguration('localCompletions.proxyPort')) {
				await syncProxy();
				if (e.affectsConfiguration('localCompletions.enabled')) {
					await refreshCopilotToken();
				}
				await checkPatch({ prompt: e.affectsConfiguration('localCompletions.enabled') });
			}
		}),
	);

	await syncProxy();
	await checkPatch({ prompt: true });
}

export function deactivate(): void { }

function findBundle(): string | undefined {
	const candidates: string[] = [];
	const ext = vscode.extensions.getExtension('GitHub.copilot-chat');
	if (ext) {
		candidates.push(path.join(ext.extensionPath, BUNDLE_RELATIVE_PATH));
	}
	candidates.push(path.join(vscode.env.appRoot, 'extensions', 'copilot', BUNDLE_RELATIVE_PATH));
	return candidates.find(c => fs.existsSync(c));
}

async function refreshCopilotToken(): Promise<void> {
	try {
		await vscode.commands.executeCommand('github.copilot.refreshToken');
	} catch (err) {
		output.appendLine(`could not refresh Copilot token: ${errMsg(err)}`);
	}
}

async function reportFailure(action: string, err: unknown): Promise<void> {
	output.appendLine(`${action} failed: ${errMsg(err)}`);
	if (err instanceof ElevationError) {
		const choice = await vscode.window.showErrorMessage(err.message, 'Copy Command');
		if (choice === 'Copy Command') {
			await vscode.env.clipboard.writeText(err.manualCommand);
		}
	} else {
		vscode.window.showErrorMessage(`Local Completions: ${action} failed: ${errMsg(err)}`);
	}
}

function errMsg(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
