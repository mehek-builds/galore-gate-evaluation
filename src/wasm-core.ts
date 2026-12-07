import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DECISION_TIMEOUT_MS = 2_000;

/** What a failed, slow or garbled core answers: a limit check holds, an evaluation sees no data. Never an allow or a sale. */
export function heldAnswer(payload: unknown): unknown {
  if (typeof payload === 'object' && payload !== null && 'Evaluate' in payload) {
    return { Evaluate: { kind: 'no_data', trigger: null, soft_breach_since: null, selling: null, last_observed_at: null } };
  }
  return { Limits: { outcome: 'HOLD', reason: 'DECISION_CORE_UNAVAILABLE', qty: 0 } };
}

export function coreBinary(): string {
  return process.env['GALORE_GATE_CORE_BIN'] || join(dirname(fileURLToPath(import.meta.url)), '../crates/gate-core/target/release/gate-core');
}

/**
 * One request to the Rust core. The child is killed with SIGKILL at the deadline, and anything but a clean
 * exit with JSON on stdout fails closed to heldAnswer.
 */
export function rustJson(payload: unknown, opts: { bin?: string; timeoutMs?: number } = {}): unknown {
  const held = heldAnswer(payload);
  const result = spawnSync(opts.bin ?? coreBinary(), [], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: opts.timeoutMs ?? DECISION_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 20,
  });
  if (result.error || result.signal || result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.length === 0) return held;
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch {
    return held;
  }
}
