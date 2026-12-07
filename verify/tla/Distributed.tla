---- MODULE Distributed ----
\* One account, two agents, one in-flight trade.
\* AI agent -> MCP client -> OrderGate.submit -> brokerage.
\*
\* Actions and the code they stand for:
\*   McpToolCall     POST /mcp in src/http.ts serveMcp. It does not read EVALUATION_VERSION.
\*                   The tool is submit_checked_order in src/mcp/server.ts, which calls OrderGate.submit.
\*                   Client side is not in this repo: @modelcontextprotocol/sdk 1.32.2
\*                   StreamableHTTPClientTransport reconnects the GET stream (client/streamableHttp.js).
\*                   It does not reissue the tool POST. A second POST is the caller sending it again.
\*   OpenDirectory   startEvaluation in src/evaluation/runtime.ts. That path does compare the version.
\*   SendCheck       OrderGate.decide writes gate_order_approved, then re-checks permission()
\*                   while Store.withAccount is held for this account.
\*   BrokerSend      await broker.submitLimitBuy inside that same lock.
\*                   AlpacaBroker.submitLimitBuy awaits POST /v2/orders (src/broker/alpaca.ts).
\*   Revoke          OrderGate.revokeMandate takes the same lock, so within Store.lockWaitMs it
\*                   cannot be acknowledged while phase is checked or awaiting.
\*   SetBroker       Store.setBroker takes the same lock. OAuth callback in src/http.ts awaits it.
\*   FinishRecorded  OrderGate.submit writes gate_order_decision, then returns.
\*   FinishAuditLost the post-send gate_entry_result write fails after retries. The before-send
\*                   record remains, and the result is EVIDENCE_NOT_RECORDED.
\*   RevokePastDeadline revokeMandate after Store.lockWaitMs while the send awaits (sendInFlight).
\*   RefuseRollupLost past the cap, the rollup write also fails; the result is EVIDENCE_NOT_RECORDED.
\*   RefuseRecorded  a refusal while decisionBudget.written < MAX_REFUSAL_AUDITS_PER_MINUTE (60).
\*   RefuseDropped   past that cap, OrderGate.noteRefusal upserts gate_refusal_rollups for the minute.
\*   GiveUp          the caller stops waiting. Not code in this repo. The await in decide keeps running.
\*   RetrySame       OrderGate.decide returns EVENT_ALREADY_ALLOCATED for an existing event id.
\*   SecondAgent     a second agent on this account. preflight returns ENTRY_PREFLIGHT_BUSY, and the
\*                   send transaction throws PRIOR_SUBMISSION_UNRESOLVED. Neither calls submitLimitBuy.
\*   LaterSubmit     a new submit after revokeMandate or setBroker has returned. permission() blocks it.
\*   Drop            the request never reaches decide. No code runs. No order.

EXTENDS Integers

\* Mutant = "none" is the code. Any other value re-opens one gap on purpose; check-distributed.sh
\* requires TLC to find it, so each invariant is shown able to fail.
CONSTANT Mutant

Budget == 60

VARIABLES
  mandate, binding, phase, orders, written, told,
  versionOk, toolAccepted, gaveUp, retried, secondHeld, later,
  forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold

vars == <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

Init ==
  /\ mandate = "active"
  /\ binding = "same"
  /\ phase = "idle"
  /\ orders = 0
  /\ written = 0
  /\ told = FALSE
  /\ versionOk = FALSE
  /\ toolAccepted = FALSE
  /\ gaveUp = FALSE
  /\ retried = FALSE
  /\ secondHeld = FALSE
  /\ later = "none"
  /\ forwardedStale = FALSE
  /\ auditLost = FALSE
  /\ refusalUnrecorded = FALSE
  /\ dropped = FALSE
  /\ rollup = 0
  /\ evidence = FALSE
  /\ auditGapTold = FALSE
  /\ refusalGapTold = FALSE

McpToolCall ==
  /\ toolAccepted = FALSE
  /\ toolAccepted' = TRUE
  /\ versionOk' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

McpMismatch ==
  /\ toolAccepted = FALSE
  /\ versionOk' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

OpenDirectory ==
  /\ versionOk = FALSE
  /\ versionOk' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

SendCheck ==
  /\ phase = "idle"
  /\ mandate = "active"
  /\ binding = "same"
  /\ phase' = "checked"
  /\ evidence' = TRUE
  /\ UNCHANGED <<mandate, binding, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, auditGapTold, refusalGapTold>>

BrokerSend ==
  /\ phase = "checked"
  /\ evidence = TRUE
  /\ phase' = "awaiting"
  /\ orders' = orders + 1
  /\ forwardedStale' = (mandate = "revoked" \/ binding = "changed")
  /\ UNCHANGED <<mandate, binding, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

Revoke ==
  /\ mandate = "active"
  /\ phase \notin {"checked", "awaiting"} \/ Mutant = "revoke_unlocked"
  /\ mandate' = "revoked"
  /\ UNCHANGED <<binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

\* Past Store.lockWaitMs, revoke applies while the send is awaiting and returns sendInFlight.
\* The send already passed SendCheck, so it is not forwarded under stale authority.
RevokePastDeadline ==
  /\ mandate = "active"
  /\ phase = "awaiting"
  /\ mandate' = "revoked"
  /\ UNCHANGED <<binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

SetBroker ==
  /\ binding = "same"
  /\ phase \notin {"checked", "awaiting"}
  /\ binding' = "changed"
  /\ UNCHANGED <<mandate, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

FinishRecorded ==
  /\ phase = "awaiting"
  /\ phase' = "done"
  /\ told' = TRUE
  /\ UNCHANGED <<mandate, binding, orders, written, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

FinishAuditLost ==
  /\ phase = "awaiting"
  /\ evidence = TRUE
  /\ phase' = "done"
  /\ told' = TRUE
  /\ auditLost' = TRUE
  /\ auditGapTold' = (Mutant /= "audit_gap_untold")
  /\ UNCHANGED <<mandate, binding, orders, written, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, refusalUnrecorded, dropped, rollup, evidence, refusalGapTold>>

RefuseRecorded ==
  /\ written < Budget
  /\ written' = written + 1
  /\ told' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

RefuseDropped ==
  /\ written >= Budget
  /\ rollup = 0
  /\ rollup' = 1
  /\ told' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, evidence, auditGapTold, refusalGapTold>>

\* Past the cap the rollup write fails too: submit returns EVIDENCE_NOT_RECORDED.
RefuseRollupLost ==
  /\ written >= Budget
  /\ refusalUnrecorded = FALSE
  /\ refusalUnrecorded' = TRUE
  /\ told' = TRUE
  /\ refusalGapTold' = (Mutant /= "refusal_gap_untold")
  /\ UNCHANGED <<mandate, binding, phase, orders, written, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, dropped, rollup, evidence, auditGapTold>>

GiveUp ==
  /\ phase \in {"checked", "awaiting"}
  /\ gaveUp = FALSE
  /\ gaveUp' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

RetrySame ==
  /\ phase \in {"checked", "awaiting", "done"}
  /\ retried = FALSE
  /\ retried' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

SecondAgent ==
  /\ phase \in {"checked", "awaiting"}
  /\ secondHeld = FALSE
  /\ secondHeld' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, later, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

LaterSubmit ==
  /\ mandate = "revoked" \/ binding = "changed"
  /\ phase \in {"idle", "done"}
  /\ later = "none"
  /\ later' = "blocked"
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, forwardedStale, auditLost, refusalUnrecorded, dropped, rollup, evidence, auditGapTold, refusalGapTold>>

Drop ==
  /\ dropped = FALSE
  /\ dropped' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, rollup, evidence, auditGapTold, refusalGapTold>>

Next ==
  \/ McpToolCall \/ McpMismatch \/ OpenDirectory \/ SendCheck \/ BrokerSend \/ Revoke \/ RevokePastDeadline \/ SetBroker
  \/ FinishRecorded \/ FinishAuditLost \/ RefuseRecorded \/ RefuseDropped \/ RefuseRollupLost
  \/ GiveUp \/ RetrySame \/ SecondAgent \/ LaterSubmit \/ Drop

Spec == Init /\ [][Next]_vars

\* The refusal budget is a straight line. A state that has already counted a refusal
\* and also moved the trade is left out of the search, so TLC reaches 60 without
\* interleaving that count with every other action. The trade bugs are still
\* reachable while the count is 0.
SearchBound ==
  /\ orders <= 2
  /\ \/ written = 0
     \/ /\ phase = "idle"
        /\ mandate = "active"
        /\ binding = "same"
        /\ orders = 0
        /\ ~toolAccepted
        /\ ~versionOk
        /\ ~gaveUp
        /\ ~retried
        /\ ~secondHeld
        /\ later = "none"
        /\ ~forwardedStale
        /\ ~auditLost
        /\ ~dropped

\* No order is forwarded unless the permission and the broker binding in force at that moment still approve it.
NoForwardUnderStaleAuthority == ~forwardedStale

\* A retried request never produces two orders.
OneOrderPerRequest == orders <= 1

\* A response that arrives after the client gave up does not create a second order.
LateResponseIsNotASecondOrder == gaveUp => orders <= 1

\* A second agent on the same account does not add an order while the first trade is in flight.
SecondAgentAddsNoOrder == secondHeld => orders <= 1

\* A trade that starts after revocation or a broker change is acknowledged is not forwarded.
LaterTradeBlocked == later /= "forwarded"

\* Every forwarded order the agent is told about has its before-send record, and a lost result record is reported to the agent.
ForwardedOrderHasEvidence == (told /\ orders > 0) => (evidence /\ (auditLost => auditGapTold))

\* Every refusal is written to the evidence record, or the agent is told it was not.
EveryRefusalIsRecorded == refusalUnrecorded => refusalGapTold

\* A tool call is accepted only after the contract version was checked.
VersionCheckedBeforeTool == toolAccepted => versionOk

====
