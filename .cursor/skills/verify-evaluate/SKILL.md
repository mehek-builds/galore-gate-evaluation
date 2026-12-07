---
name: verify-evaluate
description: "Check that a hard-floor sale is not delayed by a headline and that leaving the session clears a sale. Use when a change touches engine.evaluate."
---

# Verify rule evaluation

A headline must not stop a sale at the hard floor, and leaving the protected session must clear a sale that had started. The harm is holding a position the member said to exit, or selling outside the session they signed.

## When a change touches this

Run the check when a diff touches `evaluate` in `src/engine.ts`, or `verify/tla/Evaluate.tla`, or `test/verify-evaluate.test.ts`.

If none of those changed, stop.

## The check

Property: with `newsHold` true and the reference price at or below `hardFloor`, `evaluate` returns a hard sell. A second call in a session the rule does not list returns off-session and clears `selling`.

Tool: the vitest calls the real `evaluate`. TLC 2.19 (tla2tools.jar release v1.7.4) only checks the small transition system: a hard-floor step does not read the headline flag, and an off-session step clears `selling`. The model allows off-session from any state, which is wider than the code. Trust the vitest for the real quote and session.

Command: `npx vitest run test/verify-evaluate.test.ts`

Read the TLC result with `/statechart` on `verify/tla/Evaluate.tla` and `verify/tla/Evaluate.cfg`. The view is `verify/tla/evaluate.view.js`.

Coverage, last confirmed at commit `bc23df1`: `evaluate`'s hard-floor branch and its off-session branch. Move this commit forward only after both tests still fail if that hard-floor `if` is skipped.

## How to read a failure

A real bug: the hard-floor case returns watch or soft while the price is at the floor, or `selling` stays set off-session. A modeling error: TLC fails on a soft-sale state the model never had. The code can sell soft. The model only tracks none and hard.

## Updating an intended change

If a headline is supposed to delay the hard floor, that is a product change. Update the test and `HardFloor` together, and say so in the PR. Do not quiet the test to match a bug.

## What this does not cover

Index confirmation, the hold window, quote staleness, and the ladder.
