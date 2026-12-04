import * as http from 'node:http';
import * as https from 'node:https';
import { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';

export interface ProxyOptions {
	/** OpenAI-compatible base URL, e.g. http://127.0.0.1:8080/v1 */
	backendUrl: string;
	/** Model name to send. Empty means "omit the field". */
	model: string;
	apiKey?: string;
}

export interface ProxyLogger {
	(message: string): void;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Copilot sends completion requests to `{proxy}/v1/engines/{model}/completions` with an
 * OpenAI-style body plus some Copilot-only fields. This server accepts those requests, rewrites
 * them into a plain OpenAI `/completions` request and streams the SSE answer straight back.
 */
export class LocalProxy {
	private server: http.Server | undefined;

	constructor(
		private readonly getOptions: () => ProxyOptions,
		private readonly log: ProxyLogger = () => { },
	) { }

	get url(): string | undefined {
		const addr = this.server?.address() as AddressInfo | null | undefined;
		return addr ? `http://127.0.0.1:${addr.port}` : undefined;
	}

	async start(port: number): Promise<string> {
		await this.stop();
		const server = http.createServer((req, res) => {
			this.handle(req, res).catch(err => {
				this.log(`proxy error: ${err instanceof Error ? err.message : String(err)}`);
				if (!res.headersSent) {
					res.writeHead(502, { 'content-type': 'application/json' });
				}
				res.end(JSON.stringify({ error: { message: 'proxy error' } }));
			});
		});
		this.server = server;
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(port, '127.0.0.1', () => {
				server.off('error', reject);
				resolve();
			});
		});
		return this.url!;
	}

	async stop(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		if (!server) {
			return;
		}
		await new Promise<void>(resolve => {
			server.close(() => resolve());
			server.closeAllConnections?.();
		});
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const path = (req.url ?? '').split('?')[0];

		if (req.method === 'POST' && /^\/v1\/engines\/[^/]+\/completions$/.test(path)) {
			return this.handleCompletions(req, res);
		}
		if (req.method === 'GET' && /\/models\/?$/.test(path)) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: [] }));
			return;
		}
		res.writeHead(404, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ error: { message: `unsupported route ${req.method} ${path}` } }));
	}

	private async handleCompletions(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const raw = await readBody(req);
		let body: Record<string, unknown>;
		try {
			body = JSON.parse(raw);
		} catch {
			res.writeHead(400, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: { message: 'invalid JSON' } }));
			return;
		}

		const options = this.getOptions();
		const upstreamBody = JSON.stringify(rewriteRequestBody(body, options.model));
		const target = new URL(joinUrl(options.backendUrl, 'completions'));
		const requestId = (req.headers['x-request-id'] as string | undefined) ?? randomUUID();
		const transport = target.protocol === 'https:' ? https : http;

		const headers: Record<string, string | number> = {
			'content-type': 'application/json',
			'content-length': Buffer.byteLength(upstreamBody),
			accept: 'text/event-stream',
		};
		if (options.apiKey) {
			headers['authorization'] = `Bearer ${options.apiKey}`;
		}

		const upstream = transport.request(target, { method: 'POST', headers }, upstreamRes => {
			const outHeaders: http.OutgoingHttpHeaders = {
				'content-type': upstreamRes.headers['content-type'] ?? 'text/event-stream',
				'cache-control': 'no-cache',
				'x-request-id': requestId,
			};
			res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
			upstreamRes.pipe(res);
			upstreamRes.on('error', () => res.destroy());
		});

		upstream.on('error', err => {
			this.log(`backend request failed (${target.origin}): ${err.message}`);
			if (!res.headersSent) {
				res.writeHead(502, { 'content-type': 'application/json', 'x-request-id': requestId });
				res.end(JSON.stringify({ error: { message: `backend unreachable: ${err.message}` } }));
			} else {
				res.destroy();
			}
		});

		// Abort the backend request when Copilot cancels (typing continues, editor closes...).
		res.on('close', () => {
			if (!res.writableFinished) {
				upstream.destroy();
			}
		});

		upstream.end(upstreamBody);
	}
}

/** Convert a Copilot completions request body into a plain OpenAI `/completions` body. */
export function rewriteRequestBody(body: Record<string, unknown>, model: string): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	const extra = (body.extra ?? {}) as { context?: unknown };

	let prompt = typeof body.prompt === 'string' ? body.prompt : '';
	if (Array.isArray(extra.context) && extra.context.length > 0) {
		const context = extra.context.filter((c): c is string => typeof c === 'string' && c.length > 0);
		if (context.length > 0) {
			prompt = `${context.join('\n')}\n${prompt}`;
		}
	}
	out.prompt = prompt;

	if (typeof body.suffix === 'string' && body.suffix.length > 0) {
		out.suffix = body.suffix;
	}
	for (const key of ['max_tokens', 'temperature', 'top_p', 'n', 'stop', 'logprobs'] as const) {
		if (body[key] !== undefined) {
			out[key] = body[key];
		}
	}
	out.stream = true;
	if (model) {
		out.model = model;
	}
	return out;
}

export function joinUrl(base: string, path: string): string {
	return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

function readBody(req: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				reject(new Error('request body too large'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}
