import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
export function rustJson(payload) {
    const bin = join(dirname(fileURLToPath(import.meta.url)), '../crates/gate-core/target/release/gate-core');
    const result = spawnSync(bin, [], { input: JSON.stringify(payload), encoding: 'utf8' });
    if (result.status !== 0 || result.stdout.length === 0) {
        throw new Error(result.stderr || 'gate-core failed');
    }
    return JSON.parse(result.stdout);
}
//# sourceMappingURL=wasm-core.js.map