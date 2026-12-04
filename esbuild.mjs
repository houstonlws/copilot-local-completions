import { build, context } from 'esbuild';

const watch = process.argv.includes('--watch');

const common = {
	bundle: true,
	platform: 'node',
	target: 'node22',
	format: 'cjs',
	sourcemap: true,
	logLevel: 'info',
};

const configs = [
	{ ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'] },
	{ ...common, entryPoints: ['src/cli.ts'], outfile: 'dist/cli.js', banner: { js: '#!/usr/bin/env node' } },
];

if (watch) {
	for (const c of configs) {
		await (await context(c)).watch();
	}
} else {
	await Promise.all(configs.map(c => build(c)));
}
