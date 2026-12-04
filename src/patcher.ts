import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';

/**
 * Patch engine for the Copilot Chat bundle (`dist/extension.js`).
 *
 * The bundle is minified and identifiers change on every release, so the patch is anchored on
 * string literals and captures identifiers with a regex. Each patch is wrapped in begin/end
 * markers, which makes applying idempotent and lets revert work without a backup.
 */

export const PATCH_VERSION = 1;
export const MARKER_BEGIN = `/*local-completions:begin v${PATCH_VERSION}*/`;
export const MARKER_END = '/*local-completions:end*/';
const MARKER_BEGIN_ANY = /\/\*local-completions:begin v\d+\*\//;

export type PatchState = 'patched' | 'patchable' | 'outdated' | 'unsupported';

export interface Analysis {
	state: PatchState;
	/** Human readable explanation, mainly for `unsupported`. */
	detail: string;
}

/**
 * Rule 1: `_auth(session, providerId)` of VSCodeCopilotTokenManager.
 *
 * Original (identifiers vary):
 *   async _auth(n,r){let o=r==="github"&&this.configurationService.getNonExtensionConfig("chat.allowAnonymousAccess");if(!n&&!o)return ...
 *
 * The injected code returns a synthetic "no auth" token pointing at the local proxy whenever the
 * user has no GitHub session and `localCompletions.enabled` is set.
 */
const AUTH_ANCHOR = /async _auth\(([\w$]+),([\w$]+)\)\{let [\w$]+=\2==="github"&&this\.configurationService\.getNonExtensionConfig\("chat\.allowAnonymousAccess"\);/;

export function buildInjection(sessionVar: string): string {
	const cfg = 'this.configurationService.getNonExtensionConfig';
	// Written as a single statement block so it can be removed by the marker pair.
	return `${MARKER_BEGIN}if(!${sessionVar}&&${cfg}("localCompletions.enabled")){` +
		`let __lcUrl=${cfg}("localCompletions.proxyUrl");` +
		'if(__lcUrl)return{kind:"success",token:"tid=local;lc=1:local",' +
		'expires_at:Math.floor(Date.now()/1000)+86400,refresh_in:3600,' +
		'sku:"no_auth_limited_copilot",individual:true,' +
		'blackbird_clientside_indexing:false,code_quote_enabled:false,code_review_enabled:false,' +
		'codesearch:false,copilotignore_enabled:false,public_suggestions:"disabled",telemetry:"disabled",' +
		'endpoints:{api:__lcUrl,proxy:__lcUrl},username:"local",isVscodeTeamMember:false,' +
		'copilot_plan:"free",organization_login_list:[]}}' +
		MARKER_END;
}

export function analyze(source: string): Analysis {
	const beginMatch = MARKER_BEGIN_ANY.exec(source);
	if (beginMatch) {
		if (beginMatch[0] === MARKER_BEGIN) {
			return { state: 'patched', detail: `patch v${PATCH_VERSION} is applied` };
		}
		return { state: 'outdated', detail: `an older patch (${beginMatch[0]}) is applied; reapply to upgrade` };
	}
	const anchor = findAnchor(source);
	if (typeof anchor === 'string') {
		return { state: 'unsupported', detail: anchor };
	}
	return { state: 'patchable', detail: 'anchor found' };
}

interface AnchorHit {
	/** Offset right after the `{` that opens the `_auth` body. */
	insertAt: number;
	sessionVar: string;
}

function findAnchor(source: string): AnchorHit | string {
	const first = source.indexOf('async _auth(');
	if (first === -1) {
		return 'anchor "async _auth(" not found; the Copilot Chat bundle layout has changed';
	}
	if (source.indexOf('async _auth(', first + 1) !== -1) {
		return 'anchor "async _auth(" is ambiguous (found more than once)';
	}
	// Only match against a short window to keep the regex fast on an 18 MB string.
	const window = source.slice(first, first + 400);
	const m = AUTH_ANCHOR.exec(window);
	if (!m || m.index !== 0) {
		return 'the body of _auth() no longer matches the expected shape (chat.allowAnonymousAccess check missing)';
	}
	const bodyStart = first + m[0].indexOf('{') + 1;
	return { insertAt: bodyStart, sessionVar: m[1] };
}

/** Returns the patched source. Throws if the source is not patchable. */
export function applyToSource(source: string): string {
	const a = analyze(source);
	if (a.state === 'patched') {
		return source;
	}
	if (a.state === 'outdated') {
		source = removeFromSource(source);
	} else if (a.state === 'unsupported') {
		throw new PatchError(a.detail);
	}
	const hit = findAnchor(source) as AnchorHit;
	const patched = source.slice(0, hit.insertAt) + buildInjection(hit.sessionVar) + source.slice(hit.insertAt);
	// Syntax check before anything touches the disk.
	new vm.Script(patched, { filename: 'extension.js' });
	return patched;
}

export function removeFromSource(source: string): string {
	const begin = MARKER_BEGIN_ANY.exec(source);
	if (!begin) {
		return source;
	}
	const end = source.indexOf(MARKER_END, begin.index);
	if (end === -1) {
		throw new PatchError('found a begin marker without a matching end marker; refusing to modify the file');
	}
	return source.slice(0, begin.index) + source.slice(end + MARKER_END.length);
}

export class PatchError extends Error { }

/** Thrown when elevation is required and could not be obtained. */
export class ElevationError extends PatchError {
	constructor(message: string, readonly manualCommand: string) {
		super(message);
	}
}

// ---------------------------------------------------------------------------------------------
// File level operations
// ---------------------------------------------------------------------------------------------

export interface FileStatus extends Analysis {
	file: string;
	writable: boolean;
}

export const BUNDLE_RELATIVE_PATH = path.join('dist', 'extension.js');

/** Resolve a user-supplied path (extension dir or bundle file) to the bundle file. */
export function resolveBundle(p: string): string {
	return p.endsWith('.js') ? p : path.join(p, BUNDLE_RELATIVE_PATH);
}

export function candidateExtensionDirs(home = os.homedir()): string[] {
	const out: string[] = [];
	const roots = [
		'/usr/share/code',
		'/usr/share/code-insiders',
		'/opt/visual-studio-code',
		'/opt/vscode',
		'/usr/lib/code',
	];
	for (const r of roots) {
		out.push(path.join(r, 'resources', 'app', 'extensions', 'copilot'));
	}
	for (const extRoot of [path.join(home, '.vscode', 'extensions'), path.join(home, '.vscode-insiders', 'extensions')]) {
		try {
			for (const name of fs.readdirSync(extRoot)) {
				if (/^github\.copilot-chat-/i.test(name)) {
					out.push(path.join(extRoot, name));
				}
			}
		} catch { /* no such dir */ }
	}
	return out.filter(d => fs.existsSync(path.join(d, BUNDLE_RELATIVE_PATH)));
}

export function getFileStatus(file: string): FileStatus {
	const source = fs.readFileSync(file, 'utf8');
	return { file, ...analyze(source), writable: isWritable(file) };
}

function isWritable(file: string): boolean {
	try {
		fs.accessSync(file, fs.constants.W_OK);
		fs.accessSync(path.dirname(file), fs.constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

export function sha256(data: string | Buffer): string {
	return createHash('sha256').update(data).digest('hex');
}

export interface WriteOptions {
	/** Try to elevate with pkexec when the file is not writable. Defaults to true. */
	elevate?: boolean;
}

/** Apply the patch to `file`. Returns `true` when the file changed. */
export async function applyToFile(file: string, options: WriteOptions = {}): Promise<boolean> {
	const original = fs.readFileSync(file, 'utf8');
	const patched = applyToSource(original);
	if (patched === original) {
		return false;
	}
	await installContent(file, patched, { backup: !MARKER_BEGIN_ANY.test(original) }, options);
	return true;
}

/** Remove the patch from `file`. Returns `true` when the file changed. */
export async function revertFile(file: string, options: WriteOptions = {}): Promise<boolean> {
	const original = fs.readFileSync(file, 'utf8');
	const reverted = removeFromSource(original);
	if (reverted === original) {
		return false;
	}
	new vm.Script(reverted, { filename: 'extension.js' });
	await installContent(file, reverted, { backup: false }, options);
	return true;
}

async function installContent(file: string, content: string, opts: { backup: boolean }, options: WriteOptions): Promise<void> {
	if (isWritable(file)) {
		if (opts.backup) {
			fs.copyFileSync(file, `${file}.lcbak`);
		}
		const tmp = `${file}.lctmp-${randomBytes(4).toString('hex')}`;
		try {
			fs.writeFileSync(tmp, content);
			fs.chmodSync(tmp, fs.statSync(file).mode);
			fs.renameSync(tmp, file);
		} finally {
			fs.rmSync(tmp, { force: true });
		}
		return;
	}

	const staged = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-patch-')), 'extension.js');
	fs.writeFileSync(staged, content);
	const script = [
		'set -e',
		opts.backup ? 'cp -p "$2" "$2.lcbak"' : 'true',
		'cp "$1" "$2.lctmp"',
		'chmod --reference="$2" "$2.lctmp"',
		'mv "$2.lctmp" "$2"',
	].join('; ');
	const manualCommand = `sudo sh -c '${script}' sh '${staged}' '${file}'`;

	if (options.elevate === false) {
		throw new ElevationError(`${file} is not writable and elevation is disabled.`, manualCommand);
	}
	try {
		await run('pkexec', ['/bin/sh', '-c', script, 'sh', staged, file]);
	} catch (err) {
		throw new ElevationError(
			`Could not write ${file} with pkexec (${err instanceof Error ? err.message : String(err)}). Run the command below in a terminal instead.`,
			manualCommand,
		);
	}
	// On failure the staged file is intentionally kept so the manual command works.
	fs.rmSync(path.dirname(staged), { recursive: true, force: true });
}

function run(cmd: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, err => (err ? reject(err) : resolve()));
	});
}
