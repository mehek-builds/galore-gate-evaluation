---
name: verify-contract
description: "Check Galore Gate contract-version handling. Use when a change touches startEvaluation or the MCP HTTP handler. The per-request property does not hold."
---

# Verify contract version

Opening a saved evaluation directory must refuse a different contract version. A tool call must also refuse a missing version. The second sentence is not true of this code. Do not weaken it and do not change the handler just to make the model pass.

## When a change touches this

Run the check when a diff touches `startEvaluation` in `src/evaluation/runtime.ts`, `createHttpServer` in `src/http.ts`, `verify/tla/ContractVersion.tla`, or `test/verify-contract.test.ts`.

If none of those changed, stop.

## The check

Property, directory: `startEvaluation` throws when `connection.json` version is not `EVALUATION_VERSION`. This passes.

Property, request: an MCP tool call is accepted only after the contract version is checked. This does not pass.

Tool: TLC 2.19 (tla2tools.jar release v1.7.4) for the order of opening the directory and posting to `/mcp`. The invariant `EveryAcceptedRequestCheckedTheVersion` is the request property. TLC finds a one-step break. That break is a finding. Vitest calls the real `startEvaluation` and a real `POST /mcp`.

Command: `npx vitest run test/verify-contract.test.ts`

The second test expects HTTP 200 with no version header. That expectation records the hole. It is not a claim that the hole is acceptable. Read the TLC result with `/statechart` on `verify/tla/ContractVersion.tla` and `verify/tla/ContractVersion.cfg`. The view is `verify/tla/contract.view.js`. A clean TLC run means someone weakened the invariant. Put the invariant back.

Coverage, last confirmed at commit `bc23df1`: `startEvaluation`'s version compare, and `createHttpServer`'s `/mcp` path, which does not read a contract version. Move this commit forward only after you re-read both. If the handler starts rejecting a missing version, change the vitest expectation and `McpPost` together, and delete this finding.

## Counterexample

1. `startEvaluation` writes `connection.json` with `version` equal to `EVALUATION_VERSION`.
2. The agent `POST`s `/mcp` `tools/list` with a bearer key and no contract version.
3. The handler in `createHttpServer` authenticates the key and serves the tool list.
4. The response status is 200.

## How to read a failure

A real bug in the directory check: a mismatched `connection.json` opens. A modeling error: TLC fails on a path that never calls `/mcp`. The known request finding is the one-step path above. Do not delete `EveryAcceptedRequestCheckedTheVersion` to clear it.

## What this does not cover

Schema changes inside a tool, or a client that sends a wrong version header. No header is checked, so a wrong header is also unchecked.
