---
name: verify-gate-mandate
description: "Model-check Galore Gate permission, entry, and fill state machines. Use when a change touches mandate status, halt, revoke, the allow/block decision, or sell-fill booking."
---

# Verify the gate state machines

Three TLA+ models cover the promises tests reach only by example. TLC is the checker because the question is whether a bad order of steps exists, not whether one function overflows. Read every TLC result with `/statechart`.

## When a change touches this

Run the checks when a diff touches any of:

- `src/gate.ts` `sign`, `revokeMandate`, `halt`, `permission`, `decide`
- `src/runner.ts` `applyBrokerOrder`
- `src/money.ts`
- `verify/tla/Mandate.tla`, `verify/tla/Decision.tla`, `verify/tla/Fill.tla`

If none of those changed, stop.

## What is checked

At commit `6cfad69`:

- `verify/tla/Mandate.tla` `ActiveAuthorization` and `RevokeIsTerminal`. A standing authorization exists only while the mandate is active and not halted. Revoke clears it. Matches `OrderGate.permission`, `revokeMandate`, and `halt`.
- `verify/tla/Decision.tla` `PassRequiresEveryCheck`. Outcome `pass` requires signed, symbol, levels, loss, and buying power, and a non-live broker. Matches the pure checks inside `OrderGate.decide` after the broker reads.
- `verify/tla/Fill.tla` `BookedNeverShrinks`. A smaller reported fill does not reduce the booked quantity. Matches `Runner.applyBrokerOrder`.
- `verify/tla/EndToEnd.tla` puts those together for one account. `LimitDecision` is `gate_core::limit_decision`. `Evaluate` is `gate_core::evaluate`. `ReportFill` is `Runner.applyBrokerOrder`. `PassRequiresAnActiveMandate` and `BookedNeverShrinks` must both hold. Confirmed at commit `f47a99c` for the Rust names, and at the commit that adds `EndToEnd.tla` for the composed model.

Bounds: each model is finite (boolean flags, or a reported fill in 0..3). No clocks, no prices, no second account. A pass is a pass of that model, not of the TypeScript.

## How to run

Use `/statechart` on each spec with its `.cfg` and view:

- `verify/tla/Mandate.tla`, config `verify/tla/Mandate.cfg`, view `verify/tla/mandate.view.js`
- `verify/tla/Decision.tla`, config `verify/tla/Decision.cfg`, view `verify/tla/decision.view.js`
- `verify/tla/Fill.tla`, config `verify/tla/Fill.cfg`, view `verify/tla/fill.view.js`

The `*Broken.cfg` files set `Broken` so the guarded action skips its check. Those runs must report a violation. If a broken config is clean, the invariant is not watching the guard.

## How to read a failure

A real bug is a path whose steps exist in the TypeScript (draft, sign, revoke, halt, submit, report a fill) and ends authorized or passed or booked backwards while the code would do the same. A modeling error is a path that uses `Broken` or a step the code does not have. Do not weaken the invariant to hide a path the code can take. Move the sync commit in this skill forward only after the specs still describe the functions named above at that commit.
