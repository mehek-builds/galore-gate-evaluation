---
name: verify-end-to-end
description: "Check the path from an AI agent through the MCP client and the Galore Gate to the brokerage, including retries, a second agent, a revoke or broker change during the send, and the evidence record. Use when a change touches OrderGate.submit, the MCP HTTP handler, or the brokerage send."
---

# Verify the path from the agent to the brokerage

One account, two agents, one in-flight trade. TLC 2.19 (tla2tools.jar release v1.7.4) searches the order of those steps. Vitest replays the same steps on `OrderGate`. The refusal budget in the model is 60, the same constant as `MAX_REFUSAL_AUDITS_PER_MINUTE`. A constraint keeps that count on a straight line so the search finishes.

## When a change touches this

Run the check when a diff touches `OrderGate.submit`, `OrderGate.decide`, `OrderGate.preflight`, `OrderGate.revokeMandate`, `OrderGate.halt`, `Store.withAccount`, `Store.setBroker`, `serveMcp` in `src/http.ts`, `submit_checked_order` in `src/mcp/server.ts`, `AlpacaBroker.submitLimitBuy`, `verify/tla/Distributed.tla`, or `test/verify-end-to-end.test.ts`.

If none of those changed, stop.

## The check

Command: `bash verify/check-distributed.sh`

The script needs `java` and tla2tools.jar v1.7.4. `JAVA` and `TLA2TOOLS` override the paths. It exits non-zero if any invariant fails or the gate replay fails.

Read a TLC result with `/statechart` on `verify/tla/Distributed.tla`. The holding run uses `verify/tla/Distributed.holds.cfg`. The view is `verify/tla/distributed.view.js`. The picture of the path is `verify/charts/end-to-end.mmd`.

Each promise is one sentence. The script requires every one of them to hold. Do not drop one to make a run green:

- A retried request never produces two orders.
- A response that arrives after the client gave up does not create a second order.
- A second agent on the same account does not add an order while the first trade is in flight.
- A trade that starts after revocation or a broker change is acknowledged is not forwarded.
- No order is forwarded unless the permission and the broker binding in force at that moment still approve it.
- Every forwarded order the agent is told about has its before-send record, and a lost result record is reported to the agent.
- Every refusal is written to the evidence record, or the agent is told it was not.
- A tool call is accepted only after the contract version was checked.

Coverage, last confirmed at the commit that added the account lock deadline: `OrderGate.submit` (the audit write and the refusal budget), `OrderGate.decide` (the permission call before `submitLimitBuy`, the existing-event return, the prior-submission check), `OrderGate.preflight` (the busy row), `OrderGate.revokeMandate`, `OrderGate.halt`, `Store.withAccount`, `Store.setBroker`, `serveMcp`, `submit_checked_order`, `AlpacaBroker.submitLimitBuy` (`POST /v2/orders`). The MCP client's GET-stream reconnect is `@modelcontextprotocol/sdk` 1.32.2 `StreamableHTTPClientTransport`. That client does not reissue the tool POST.

## How to read a failure

A real bug: the gate replay does what TLC describes. A modeling error: TLC reports a second order, or a later trade forwarded after revoke, while `npx vitest run test/verify-end-to-end.test.ts` still passes. The paper broker records the order synchronously; the replay yields inside `submitLimitBuy` so the member action can finish during the same await that `AlpacaBroker.submitLimitBuy` spends on `POST /v2/orders`.

Skipping the busy check in `preflight` makes the second-agent test fail. The send transaction's prior-submission check still stops a second order. Move the commit above forward only after that test still fails when the busy check is skipped.

## Updating an intended change

If a forwarded order is supposed to complete after revoke has returned, change `BrokerSend` and the replay together and say so. Do not drop `NoForwardUnderStaleAuthority`. If the refusal budget is supposed to skip evidence rows, change `RefuseDropped` and the replay together and say so.

## What this does not cover

A second event id after the first order has filled. With `duplicateWindowSeconds` set to 0 that is a new trade. Live orders, which this build rejects. More than two agents. The brokerage rejecting a duplicate `client_order_id` on its own.

## The lock deadline and the mutants

`Store.withAccount` has a wait deadline (`Store.lockWaitMs`, 15 s by default). `RevokePastDeadline` models a revoke that applies past it while the send awaits; it returns `sendInFlight` and writes `gate_restricted_while_send_in_flight`. `FinishAuditLost` and `RefuseRollupLost` model a lost result record and a lost refusal rollup; both tell the agent `EVIDENCE_NOT_RECORDED`.

The script also runs three mutants and requires TLC to find each one: `Distributed.mutant-revoke_unlocked.cfg` (revoke ignores the lock, caught by `NoForwardUnderStaleAuthority`), `Distributed.mutant-audit_gap_untold.cfg` (a lost result is reported as a plain outcome, caught by `ForwardedOrderHasEvidence`), and `Distributed.mutant-refusal_gap_untold.cfg` (a lost refusal is not reported, caught by `EveryRefusalIsRecorded`). If a mutant ever holds, that invariant can no longer fail and the script stops. `test/close-e2e-fixes.test.ts` replays the deadline, hold, and evidence-gap cases on `OrderGate`.
