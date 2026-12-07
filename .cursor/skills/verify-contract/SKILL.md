---
name: verify-contract
description: "Check Galore Gate contract-version handling. Use when a change touches startEvaluation or the MCP HTTP handler."
---

# Verify contract version

Opening a saved evaluation directory must refuse a different contract version. A tool call is accepted only after the contract version was checked. A missing `x-galore-contract-version` is the transition and is accepted by default. With `GALORE_REQUIRE_CONTRACT_VERSION=1` (or `true`) a missing version is HTTP 400. Any value other than `1`, `true`, `0`, `false` or empty stops the server at startup. An explicit version other than `1` or `0.1.0-eval.1` is rejected. `1` is the contractVersion galore-sdk sends.

## When a change touches this

Run the check when a diff touches `startEvaluation` in `src/evaluation/runtime.ts`, `createHttpServer` in `src/http.ts`, `verify/tla/ContractVersion.tla`, or `test/verify-contract.test.ts`.

If none of those changed, stop.

## The check

Property, directory: `startEvaluation` throws when `connection.json` version is not `EVALUATION_VERSION`. This passes.

Property, request: an MCP tool call is accepted only after the contract version is checked. `serveMcp` reads `x-galore-contract-version` or a body `contractVersion` before the tool runs. Missing is accepted unless `GALORE_REQUIRE_CONTRACT_VERSION` is set, then it is HTTP 400. `1` and `0.1.0-eval.1` are accepted. Anything else is HTTP 400.

Tool: TLC 2.19 (tla2tools.jar release v1.7.4). The invariant `EveryAcceptedRequestCheckedTheVersion` is the request property. `McpPostVersioned` and `McpPostMissing` set `versionOk` in the same step as `accepted`; `McpPostMissing` is enabled only when `Require` is FALSE. `McpReject` checks and does not accept. `ContractVersionRequired.cfg` also checks `EveryAcceptedRequestPresentedAVersion` with `Require = TRUE`; it holds. `ContractVersionDefault.cfg` checks that same invariant with `Require = FALSE` and must fail: `verify/check-distributed.sh` stops if it holds, so the default is never reported as enforcing a version.

Commands: `npx vitest run test/verify-contract.test.ts` and `bash verify/check-distributed.sh`

Read the TLC result with `/statechart` on `verify/tla/ContractVersion.tla` and `verify/tla/ContractVersion.cfg`. The view is `verify/tla/contract.view.js`. Do not drop `EveryAcceptedRequestCheckedTheVersion`.

Coverage, last confirmed at the commit that added the per-request check: `startEvaluation`'s version compare, and `presentedContract` in `createHttpServer`.

## How to read a failure

A real bug: a mismatched `connection.json` opens, or `POST /mcp` with `x-galore-contract-version: 9` returns 200. A modeling error: TLC fails while this vitest command passes.

## What this does not cover

Schema changes inside a tool. The header `1` is the connector contract from galore-sdk, not a promise that every future SDK release sends that header.
