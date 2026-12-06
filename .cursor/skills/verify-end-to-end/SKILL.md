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
- Every forwarded order the agent is told about has a matching evidence record.
- Every refusal is written to the evidence record.
- A tool call is accepted only after the contract version was checked.

Coverage, last confirmed at the commit that added the account lock deadline: `OrderGate.submit` (the audit write and the refusal budget), `OrderGate.decide` (the permission call before `submitLimitBuy`, the existing-event return, the prior-submission check), `OrderGate.preflight` (the busy row), `OrderGate.revokeMandate`, `OrderGate.halt`, `Store.withAccount`, `Store.setBroker`, `serveMcp`, `submit_checked_order`, `AlpacaBroker.submitLimitBuy` (`POST /v2/orders`). The MCP client's GET-stream reconnect is `@modelcontextprotocol/sdk` 1.32.2 `StreamableHTTPClientTransport`. That client does not reissue the tool POST.

## How to read a failure

A real bug: the gate replay does what TLC describes. A modeling error: TLC reports a second order, or a later trade forwarded after revoke, while `npx vitest run test/verify-end-to-end.test.ts` still passes. The paper broker records the order synchronously; the replay yields inside `submitLimitBuy` so the member action can finish during the same await that `AlpacaBroker.submitLimitBuy` spends on `POST /v2/orders`.

Skipping the busy check in `preflight` makes the second-agent test fail. The send transaction's prior-submission check still stops a second order. Move the commit above forward only after that test still fails when the busy check is skipped.

## Updating an intended change

If a forwarded order is supposed to complete after revoke has returned, change `BrokerSend` and the replay together and say so. Do not drop `NoForwardUnderStaleAuthority`. If the refusal budget is supposed to skip evidence rows, change `RefuseDropped` and the replay together and say so.

## What this does not cover

A second event id after the first order has filled. With `duplicateWindowSeconds` set to 0 that is a new trade. Live orders, which this build rejects. More than two agents. The brokerage rejecting a duplicate `client_order_id` on its own.

## What the model does not cover

`Store.withAccount` has a wait deadline (`Store.lockWaitMs`, 15 s by default). The model has no clock, so it treats the lock as held for the whole send. `test/close-e2e-fixes.test.ts` covers the deadline instead:

- A submit that is not granted the lock in time sends nothing, marks its reservation rejected with `ACCOUNT_LOCK_TIMEOUT`, and does not block the next trade.
- Revoke and halt only take authority away. Past the deadline they apply anyway and return `sendInFlight: true`: a send that passed its final permission check before them may still complete. Trades that start after they return are still refused.
- A call for the same account from inside the hold, including after an await, runs at once. A call for another account takes that account's lock.
- Every outcome whose brokerage call started reports `EVIDENCE_NOT_RECORDED` when its evidence row was not written, whatever its status.
