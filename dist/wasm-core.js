import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const DECISION_TIMEOUT_MS = 2_000;
export function rustJson(payload) {
    const bin = join(dirname(fileURLToPath(import.meta.url)), '../crates/gate-core/target/release/gate-core');
    const held = { Limits: { outcome: 'HOLD', reason: 'DECISION_CORE_UNAVAILABLE', qty: 0 } };
    const result = spawnSync(bin, [], { input: JSON.stringify(payload), encoding: 'utf8', timeout: DECISION_TIMEOUT_MS });
    if (result.error || result.status !== 0 || result.stdout.length === 0)
        return held;
    try {
        return JSON.parse(result.stdout);
    }
    catch {
        return held;
    }
}
//# sourceMappingURL=wasm-core.js.map