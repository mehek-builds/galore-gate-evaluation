---
name: verify-fill
description: "Check that a smaller broker fill snapshot does not reduce a booked Night Stop sale. Use when a change touches Runner.applyBrokerOrder."
---

# Verify booked fills

A later broker snapshot with fewer shares filled must not shrink the booked sale. The harm is selling the same shares again or forgetting a fill.

## When a change touches this

Run the check when a diff touches `Runner.applyBrokerOrder` in `src/runner.ts`, or `verify/tla/FillBook.tla`, or `test/verify-fill.test.ts`.

If none of those changed, stop.

## The check

Property: after `applyBrokerOrder` has booked a fill, a snapshot with a smaller `filledQty` leaves the stored `filledQty` and `soldQty` where they were.

Tool: vitest drives `Runner.tick`, which calls `applyBrokerOrder`. TLC 2.19 (tla2tools.jar release v1.7.4) checks a fill count that only stays or grows, bounded at 3. TLC does not read TypeScript.

Command: `npx vitest run test/verify-fill.test.ts`

Read the TLC result with `/statechart` on `verify/tla/FillBook.tla` and `verify/tla/FillBook.cfg`. The view is `verify/tla/fill.view.js`.

Coverage, last confirmed at commit `bc23df1`: the `filledQty` backwards return in `Runner.applyBrokerOrder`. Move this commit forward only after a smaller snapshot still leaves `filledQty` unchanged.

## How to read a failure

A real bug: the stored fill becomes the smaller snapshot. A modeling error: TLC complains about a count above 3. The test uses one open order of 5 shares with 3 already booked and a snapshot of 1.

## Updating an intended change

If a corrected snapshot is supposed to reduce a booked fill, change the test and `Report` together. That is a product decision, not a silent spec edit.

## What this does not cover

Partial fills that grow, identity mismatches, and more than one order.
