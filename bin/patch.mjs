#!/usr/bin/env node
// Thin launcher so the CLI can be referenced from an apt hook without knowing the dist layout.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
require(join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js'));
