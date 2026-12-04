import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	analyze,
	applyToFile,
	applyToSource,
	candidateExtensionDirs,
	getFileStatus,
	MARKER_BEGIN,
	removeFromSource,
	resolveBundle,
	revertFile,
	sha256,
} from '../src/patcher';

const SNIPPET =
	'class X{async _auth(n,r){let o=r==="github"&&this.configurationService.getNonExtensionConfig("chat.allowAnonymousAccess");' +
	'if(!n&&!o)return{kind:"failure",reason:"GitHubLoginFailed"};return{kind:"success"}}}';

describe('patcher on a synthetic snippet', () => {
	it('applies once, is idempotent and reverts exactly', () => {
		expect(analyze(SNIPPET).state).toBe('patchable');
		const patched = applyToSource(SNIPPET);
		expect(patched).toContain(MARKER_BEGIN);
		expect(patched).toContain('if(!n&&this.configurationService.getNonExtensionConfig("localCompletions.enabled"))');
		expect(analyze(patched).state).toBe('patched');
		expect(applyToSource(patched)).toBe(patched);
		expect(removeFromSource(patched)).toBe(SNIPPET);
	});

	it('uses the captured identifier names', () => {
		const renamed = SNIPPET.replace(/\bn\b/g, 'a$').replace(/\br\b/g, 'bb').replace(/\bo\b/g, 'cc');
		expect(applyToSource(renamed)).toContain('if(!a$&&');
	});

	it('refuses an unknown layout', () => {
		expect(analyze('class X{}').state).toBe('unsupported');
		const changed = SNIPPET.replace('chat.allowAnonymousAccess', 'chat.somethingElse');
		expect(analyze(changed).state).toBe('unsupported');
		expect(() => applyToSource(changed)).toThrow(/no longer matches/);
	});

	it('refuses an ambiguous anchor', () => {
		expect(analyze(SNIPPET + SNIPPET).detail).toMatch(/ambiguous/);
	});

	it('refuses a begin marker without an end marker', () => {
		const broken = SNIPPET + MARKER_BEGIN;
		expect(() => removeFromSource(broken)).toThrow(/end marker/);
	});

	it('resolves extension dirs to the bundle file', () => {
		expect(resolveBundle('/x/copilot')).toBe(path.join('/x/copilot', 'dist', 'extension.js'));
		expect(resolveBundle('/x/extension.js')).toBe('/x/extension.js');
	});
});

describe('patcher on a writable file', () => {
	let dir: string;
	let file: string;
	beforeAll(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-test-'));
		file = path.join(dir, 'extension.js');
		fs.writeFileSync(file, SNIPPET);
	});
	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('applies, backs up, and reverts', async () => {
		expect(await applyToFile(file)).toBe(true);
		expect(getFileStatus(file).state).toBe('patched');
		expect(fs.readFileSync(`${file}.lcbak`, 'utf8')).toBe(SNIPPET);
		expect(await applyToFile(file)).toBe(false);
		expect(await revertFile(file)).toBe(true);
		expect(sha256(fs.readFileSync(file))).toBe(sha256(SNIPPET));
		expect(await revertFile(file)).toBe(false);
	});
});

// Runs against the real installed bundle (copied to a temp dir), when one exists.
const installed = candidateExtensionDirs().map(resolveBundle)[0];
describe.skipIf(!installed)('patcher on the installed Copilot Chat bundle', () => {
	it('applies, compiles, is idempotent and reverts byte-for-byte', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-real-'));
		try {
			const file = path.join(dir, 'extension.js');
			fs.copyFileSync(installed, file);
			const originalHash = sha256(fs.readFileSync(file));

			const status = getFileStatus(file);
			expect(['patchable', 'patched']).toContain(status.state);

			if (status.state === 'patched') {
				await revertFile(file);
			}
			expect(await applyToFile(file)).toBe(true);
			expect(getFileStatus(file).state).toBe('patched');
			expect(await applyToFile(file)).toBe(false);
			expect(await revertFile(file)).toBe(true);
			expect(sha256(fs.readFileSync(file))).toBe(sha256(fs.readFileSync(`${file}.lcbak`)));
			if (status.state === 'patchable') {
				expect(sha256(fs.readFileSync(file))).toBe(originalHash);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 120_000);
});

describe('injected code behaviour', () => {
	const run = (session: unknown, settings: Record<string, unknown>) => {
		const patched = applyToSource(SNIPPET);
		const cls = new Function(`${patched};return X;`)();
		const inst = new cls();
		inst.configurationService = { getNonExtensionConfig: (k: string) => settings[k] };
		return inst._auth(session, 'github');
	};

	it('returns a local no-auth token when signed out and enabled', async () => {
		const r = await run(undefined, { 'localCompletions.enabled': true, 'localCompletions.proxyUrl': 'http://127.0.0.1:9' });
		expect(r.kind).toBe('success');
		expect(r.sku).toBe('no_auth_limited_copilot');
		expect(r.endpoints.proxy).toBe('http://127.0.0.1:9');
		expect(r.expires_at).toBeGreaterThan(Date.now() / 1000);
	});

	it('falls through to the original behaviour otherwise', async () => {
		expect((await run(undefined, {})).reason).toBe('GitHubLoginFailed');
		expect((await run(undefined, { 'localCompletions.enabled': true })).reason).toBe('GitHubLoginFailed');
		expect((await run({ account: 1 }, { 'localCompletions.enabled': true, 'localCompletions.proxyUrl': 'x' })).kind).toBe('success');
	});
});
