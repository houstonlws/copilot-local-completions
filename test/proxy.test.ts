import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalProxy, rewriteRequestBody } from '../src/proxy';

describe('rewriteRequestBody', () => {
	it('drops copilot-only fields, merges context and forces the model', () => {
		const out = rewriteRequestBody({
			prompt: 'def f(',
			suffix: '\nreturn 1',
			max_tokens: 64,
			temperature: 0,
			top_p: 1,
			n: 1,
			stop: ['\n\n'],
			stream: true,
			nwo: 'a/b',
			code_annotations: true,
			extra: { language: 'python', context: ['# ctx one', '# ctx two'], prompt_tokens: 3 },
		}, 'my-model');
		expect(out).toEqual({
			prompt: '# ctx one\n# ctx two\ndef f(',
			suffix: '\nreturn 1',
			max_tokens: 64,
			temperature: 0,
			top_p: 1,
			n: 1,
			stop: ['\n\n'],
			stream: true,
			model: 'my-model',
		});
	});

	it('omits the model and empty suffix when not configured', () => {
		const out = rewriteRequestBody({ prompt: 'x', suffix: '' }, '');
		expect(out).toEqual({ prompt: 'x', stream: true });
	});
});

describe('LocalProxy', () => {
	let backend: http.Server;
	let backendUrl: string;
	let received: { url?: string; auth?: string; body?: any } = {};
	let backendClosed = false;
	let proxy: LocalProxy;
	let proxyUrl: string;
	let hang = false;

	beforeEach(async () => {
		received = {};
		backendClosed = false;
		hang = false;
		backend = http.createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on('data', c => chunks.push(c));
			req.on('end', () => {
				received = { url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) };
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				res.write('data: {"choices":[{"index":0,"text":"hel","finish_reason":null}]}\n\n');
				res.on('close', () => { backendClosed = true; });
				if (hang) {
					return;
				}
				res.write('data: {"choices":[{"index":0,"text":"lo","finish_reason":"stop"}]}\n\n');
				res.end('data: [DONE]\n\n');
			});
		});
		await new Promise<void>(r => backend.listen(0, '127.0.0.1', r));
		backendUrl = `http://127.0.0.1:${(backend.address() as AddressInfo).port}/v1`;
		proxy = new LocalProxy(() => ({ backendUrl, model: 'm1', apiKey: 'sekret' }));
		proxyUrl = await proxy.start(0);
	});

	afterEach(async () => {
		await proxy.stop();
		backend.closeAllConnections();
		await new Promise<void>(r => backend.close(() => r()));
	});

	it('translates the request and streams the SSE response through', async () => {
		const res = await fetch(`${proxyUrl}/v1/engines/gpt-41-copilot/completions`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-request-id': 'req-1' },
			body: JSON.stringify({ prompt: 'a', suffix: 'b', stream: true, max_tokens: 5, extra: { language: 'ts' } }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get('x-request-id')).toBe('req-1');
		const text = await res.text();
		expect(text).toContain('"text":"hel"');
		expect(text).toContain('"text":"lo"');
		expect(text).toContain('[DONE]');
		expect(received.url).toBe('/v1/completions');
		expect(received.auth).toBe('Bearer sekret');
		expect(received.body).toEqual({ prompt: 'a', suffix: 'b', max_tokens: 5, stream: true, model: 'm1' });
	});

	it('aborts the backend request when the client cancels', async () => {
		hang = true;
		const ac = new AbortController();
		const res = await fetch(`${proxyUrl}/v1/engines/x/completions`, {
			method: 'POST',
			body: JSON.stringify({ prompt: 'a' }),
			signal: ac.signal,
		});
		const reader = res.body!.getReader();
		await reader.read();
		ac.abort();
		await reader.cancel().catch(() => { });
		for (let i = 0; i < 50 && !backendClosed; i++) {
			await new Promise(r => setTimeout(r, 20));
		}
		expect(backendClosed).toBe(true);
	});

	it('returns 502 when the backend is down and 404 on unknown routes', async () => {
		const dead = new LocalProxy(() => ({ backendUrl: 'http://127.0.0.1:1/v1', model: '' }));
		const url = await dead.start(0);
		const res = await fetch(`${url}/v1/engines/x/completions`, { method: 'POST', body: '{"prompt":"a"}' });
		expect(res.status).toBe(502);
		expect((await fetch(`${url}/nope`)).status).toBe(404);
		await dead.stop();
	});
});
