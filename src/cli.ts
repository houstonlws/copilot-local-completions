import {
	applyToFile,
	candidateExtensionDirs,
	ElevationError,
	getFileStatus,
	resolveBundle,
	revertFile,
} from './patcher';

const USAGE = `Usage: copilot-local-patch <status|apply|revert> [--path <extension dir or extension.js>] [--no-elevate]

Without --path the usual VS Code locations are searched.
Exit codes: 0 ok, 1 error or unsupported bundle, 2 usage.`;

async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	if (!command || !['status', 'apply', 'revert'].includes(command)) {
		console.error(USAGE);
		return 2;
	}
	const paths: string[] = [];
	let elevate = true;
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === '--path' && rest[i + 1]) {
			paths.push(resolveBundle(rest[++i]));
		} else if (rest[i] === '--no-elevate') {
			elevate = false;
		} else {
			console.error(USAGE);
			return 2;
		}
	}
	if (paths.length === 0) {
		paths.push(...candidateExtensionDirs().map(resolveBundle));
	}
	if (paths.length === 0) {
		console.error('No Copilot Chat bundle found. Pass --path.');
		return 1;
	}

	let failed = false;
	for (const file of paths) {
		try {
			const status = getFileStatus(file);
			if (command === 'status') {
				console.log(`${status.state.padEnd(11)} ${file}  (${status.detail}${status.writable ? '' : '; needs elevation'})`);
				failed ||= status.state === 'unsupported';
			} else if (command === 'apply') {
				const changed = await applyToFile(file, { elevate });
				console.log(`${changed ? 'patched' : 'already patched'}: ${file}`);
			} else {
				const changed = await revertFile(file, { elevate });
				console.log(`${changed ? 'reverted' : 'not patched'}: ${file}`);
			}
		} catch (err) {
			failed = true;
			console.error(`${file}: ${err instanceof Error ? err.message : String(err)}`);
			if (err instanceof ElevationError) {
				console.error(err.manualCommand);
			}
		}
	}
	return failed ? 1 : 0;
}

main(process.argv.slice(2)).then(code => process.exit(code), err => {
	console.error(err);
	process.exit(1);
});
