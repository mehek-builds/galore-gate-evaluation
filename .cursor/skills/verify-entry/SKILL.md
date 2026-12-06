---
name: verify-entry
description: "Check that retrying the same Galore Gate trade does not send a second brokerage order. Use when a change touches OrderGate.decide or submit."
---

# Verify trade retry

Sending the same event again must not create a second brokerage order. The harm is a double buy.

## When a change touches this

Run the check when a diff touches the `existing` event lookup or the `EVENT_ALREADY_ALLOCATED` throw in `OrderGate.decide` (`src/gate.ts`), or `verify/tla/Entry.tla`, or `test/verify-entry.test.ts`.

If none of those changed, stop.

## The check

Property: the first `submit` for an event id is the only one that can call `submitLimitBuy`.

Tool: TLC 2.19 (tla2tools.jar release v1.7.4) for the order of first submit and retry. Vitest drives the real gate because TLC does not read TypeScript.

Command: `npx vitest run test/verify-entry.test.ts`

Read the TLC result with `/statechart` on `verify/tla/Entry.tla` and `verify/tla/Entry.cfg`. The view is `verify/tla/entry.view.js`.

Coverage, last confirmed at commit `bc23df1`: the early `EVENT_ALREADY_ALLOCATED` return in `OrderGate.decide`, before the broker send. The in-transaction check and the unique row are a second lock. This test watches the early return: a retry is HOLD and names the original order id. Move this commit forward only after a retry of the same event id still does that.

## How to read a failure

A real bug: the retry is not HOLD `EVENT_ALREADY_ALLOCATED`, or `submitLimitBuy` runs twice. A modeling error: TLC fails while this vitest command passes. Removing only the early return currently turns the retry into BLOCK from the later transaction. That still fails this test. It does not by itself send a second order.

## Updating an intended change

If a retry is supposed to return a new reason, change the test and the `Retry` action together. Do not delete `AtMostOneBrokerSend`.

## What this does not cover

A retry that gets past both the early return and the unique row. Prices and permissions.
