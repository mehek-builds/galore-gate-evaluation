---
name: verify-permission
description: "Check that a revoked or halted Galore Gate permission cannot allow a trade. Use when a change touches OrderGate draft, sign, revokeMandate, halt, or permission."
---

# Verify permission grant and revoke

A revoked or halted permission must not let an agent trade. The harm is a brokerage order after the member took the permission away.

## When a change touches this

Run the check when a diff touches `OrderGate.draft`, `OrderGate.sign`, `OrderGate.revokeMandate`, `OrderGate.halt`, or `OrderGate.permission` in `src/gate.ts`, or `verify/tla/Permission.tla`, or `test/verify-permission.test.ts`.

If none of those changed, stop.

## The check

Property: a trade is allowed only while the mandate is active and not halted.

Tool: TLC 2.19 (tla2tools.jar release v1.7.4, 8 August 2024) for the order of draft, sign, revoke, halt, and submit. Vitest on the real `OrderGate` for the guard itself. No TypeScript model checker is installed here, so the per-input check is the test, not a hand model.

Command: `npx vitest run test/verify-permission.test.ts`

Read the TLC result with `/statechart` on `verify/tla/Permission.tla` and `verify/tla/Permission.cfg`. The view is `verify/tla/permission.view.js`.

Coverage, last confirmed at commit `bc23df1`: `OrderGate.draft`, `sign`, `revokeMandate`, `halt`, `permission`. Move this commit forward only after you confirm the spec still names those functions and the test still fails if the active-status guard is removed.

## How to read a failure

A real bug: `submit` after `revokeMandate` or `halt` returns PASS, or `sign` succeeds on a revoked row. A modeling error: the failure is only inside TLC and the vitest command still passes. Do not edit the invariant to hide a PASS.

## Updating an intended change

If a new status is a real mandate state, add it to `phase` in `verify/tla/Permission.tla` and to the test. Do not add a status only to make TLC pass.

## What this does not cover

Broker reads, prices, and a second account. One mandate. Submit is one action, matching one `submit` call, not the awaits inside it.
