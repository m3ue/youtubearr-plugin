// Checks the plugin's manifest and entrypoint the way M3U Editor's plugin host (API 2) will.
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const expectedId = process.argv[2];
const fail = (message) => {
    console.error(message);
    process.exit(1);
};

let manifest;
try {
    manifest = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
} catch (error) {
    fail(`plugin.json must contain valid JSON: ${error.message}`);
}

for (const field of ['id', 'name', 'version', 'api_version', 'entrypoint']) {
    if (typeof manifest[field] !== 'string' || manifest[field].trim() === '') {
        fail(`Missing required manifest field: ${field}`);
    }
}
if (expectedId && manifest.id !== expectedId) {
    fail(`Expected plugin id ${expectedId}, found ${manifest.id}`);
}
if (manifest.api_version.replace(/^v/, '').split('.')[0] !== '2') {
    fail(`api_version must be 2.x for M3U Editor 1.0, found ${manifest.api_version}`);
}
if (!manifest.entrypoint.endsWith('.js')) {
    fail(`The entrypoint must be a JavaScript file, found ${manifest.entrypoint}`);
}

const entrypoint = join(root, manifest.entrypoint);
if (!existsSync(entrypoint)) {
    fail(`Missing entrypoint file: ${manifest.entrypoint}`);
}
const source = readFileSync(entrypoint, 'utf8');
for (const name of ['runAction', 'runHook']) {
    if (!new RegExp(`export\\s+(async\\s+)?function\\s+${name}\\b`).test(source)) {
        fail(`${manifest.entrypoint} must export ${name}`);
    }
}
try {
    execFileSync(process.execPath, ['--check', entrypoint], { stdio: 'inherit' });
} catch {
    fail(`${manifest.entrypoint} has a syntax error`);
}

console.log(`Validated ${manifest.id} ${manifest.version} (plugin API ${manifest.api_version}).`);
