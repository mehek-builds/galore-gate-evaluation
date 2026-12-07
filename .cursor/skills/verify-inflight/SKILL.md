---
name: verify-inflight
description: "Check that a broker change or a revoke blocks the next Galore Gate trade after one has already been sent. Use when a change touches OrderGate.permission, Store.setBroker, or revokeMandate."
---

# Verify a rule change or revoke while a trade exists

After one trade has been sent, connecting a different broker or revoking the permission must block the next trade. The harm is a second order under authority the member no longer gave.

## When a change touches this

Run the check when a diff touches the `BROKER_BINDING_CHANGED` check or the active-status check in `OrderGate.permission` (`src/gate.ts`), `Store.setBroker`, `verify/tla/InFlight.tla`, or `test/verify-inflight.test.ts`.

If none of those changed, stop.

## The check

Property: `submit` returns pass only while the stored broker binding still matches and the mandate is not revoked.

Tool: TLC 2.19 (tla2tools.jar release v1.7.4) for the order of set-broker, revoke, and submit. Vitest runs those functions on the real gate. One account, two event ids.

Command: `npx vitest run test/verify-inflight.test.ts`

Read the TLC result with `/statechart` on `verify/tla/InFlight.tla` and `verify/tla/InFlight.cfg`. The view is `verify/tla/inflight.view.js`.

Coverage, last confirmed at commit `bc23df1`: `OrderGate.permission` binding compare and active-status check, `Store.setBroker`, `OrderGate.revokeMandate`. Move this commit forward only after both tests still fail if that binding compare is skipped.

## How to read a failure

A real bug: the second `submit` is PASS, or `submitLimitBuy` runs twice. A modeling error: TLC fails while this vitest command passes. The in-flight order in the test has already filled before the revoke. The model does not track the brokerage's fill.

## Updating an intended change

If a broker change is supposed to keep the old permission, change the test and `SetBroker` together and say so. Do not drop `PassRequiresCurrentAuthority`.

## What this does not cover

A submit that is inside `submitLimitBuy` at the moment of revoke. That window is the end-to-end model in `verify/tla/Distributed.tla`.
