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
\*   SendCheck       OrderGate.decide, the permission() call immediately before submitLimitBuy (src/gate.ts).
\*   BrokerSend      await broker.submitLimitBuy in OrderGate.decide. permission() is not called again.
\*                   AlpacaBroker.submitLimitBuy awaits POST /v2/orders (src/broker/alpaca.ts).
\*   Revoke          OrderGate.revokeMandate. A member and an agent are different serveMcp lanes
\*                   (the lane key includes actor), so revoke runs while submitLimitBuy is in its await.
\*   SetBroker       Store.setBroker, from the OAuth callback in src/http.ts.
\*   FinishRecorded  OrderGate.submit writes audit kind gate_order_decision, then returns.
\*   FinishAuditLost the catch around that write. The decision is still returned. Same catch
\*                   covers gate_entry_result inside decide, which is after the brokerage call.
\*   RefuseRecorded  a refusal while decisionBudget.written < MAX_REFUSAL_AUDITS_PER_MINUTE (60).
\*   RefuseDropped   the early return in OrderGate.submit once written >= 60. No audit row.
\*   GiveUp          the caller stops waiting. Not code in this repo. The await in decide keeps running.
\*   RetrySame       OrderGate.decide returns EVENT_ALREADY_ALLOCATED for an existing event id.
\*   SecondAgent     a second agent on this account. preflight returns ENTRY_PREFLIGHT_BUSY, and the
\*                   send transaction throws PRIOR_SUBMISSION_UNRESOLVED. Neither calls submitLimitBuy.
\*   LaterSubmit     a new submit after revokeMandate or setBroker has returned. permission() blocks it.
\*   Drop            the request never reaches decide. No code runs. No order.

EXTENDS Integers

Budget == 60

VARIABLES
  mandate, binding, phase, orders, written, told,
  versionOk, toolAccepted, gaveUp, retried, secondHeld, later,
  forwardedStale, auditLost, refusalUnrecorded, dropped

vars == <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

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

McpToolCall ==
  /\ toolAccepted = FALSE
  /\ toolAccepted' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

OpenDirectory ==
  /\ versionOk = FALSE
  /\ versionOk' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

SendCheck ==
  /\ phase = "idle"
  /\ mandate = "active"
  /\ binding = "same"
  /\ phase' = "checked"
  /\ UNCHANGED <<mandate, binding, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

BrokerSend ==
  /\ phase = "checked"
  /\ phase' = "awaiting"
  /\ orders' = orders + 1
  /\ forwardedStale' = (mandate = "revoked" \/ binding = "changed")
  /\ UNCHANGED <<mandate, binding, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, auditLost, refusalUnrecorded, dropped>>

Revoke ==
  /\ mandate = "active"
  /\ mandate' = "revoked"
  /\ UNCHANGED <<binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

SetBroker ==
  /\ binding = "same"
  /\ binding' = "changed"
  /\ UNCHANGED <<mandate, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

FinishRecorded ==
  /\ phase = "awaiting"
  /\ phase' = "done"
  /\ told' = TRUE
  /\ UNCHANGED <<mandate, binding, orders, written, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

FinishAuditLost ==
  /\ phase = "awaiting"
  /\ phase' = "done"
  /\ told' = TRUE
  /\ auditLost' = TRUE
  /\ UNCHANGED <<mandate, binding, orders, written, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, refusalUnrecorded, dropped>>

RefuseRecorded ==
  /\ written < Budget
  /\ written' = written + 1
  /\ told' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

RefuseDropped ==
  /\ written >= Budget
  /\ refusalUnrecorded' = TRUE
  /\ told' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, dropped>>

GiveUp ==
  /\ phase \in {"checked", "awaiting"}
  /\ gaveUp = FALSE
  /\ gaveUp' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

RetrySame ==
  /\ phase \in {"checked", "awaiting", "done"}
  /\ retried = FALSE
  /\ retried' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

SecondAgent ==
  /\ phase \in {"checked", "awaiting"}
  /\ secondHeld = FALSE
  /\ secondHeld' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, later, forwardedStale, auditLost, refusalUnrecorded, dropped>>

LaterSubmit ==
  /\ mandate = "revoked" \/ binding = "changed"
  /\ phase \in {"idle", "done"}
  /\ later = "none"
  /\ later' = "blocked"
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, forwardedStale, auditLost, refusalUnrecorded, dropped>>

Drop ==
  /\ dropped = FALSE
  /\ dropped' = TRUE
  /\ UNCHANGED <<mandate, binding, phase, orders, written, told, versionOk, toolAccepted, gaveUp, retried, secondHeld, later, forwardedStale, auditLost, refusalUnrecorded>>

Next ==
  \/ McpToolCall \/ OpenDirectory \/ SendCheck \/ BrokerSend \/ Revoke \/ SetBroker
  \/ FinishRecorded \/ FinishAuditLost \/ RefuseRecorded \/ RefuseDropped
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

\* Every forwarded order the agent is told about has a matching evidence record.
ForwardedOrderHasEvidence == (told /\ orders > 0) => ~auditLost

\* Every refusal is written to the evidence record.
EveryRefusalIsRecorded == ~refusalUnrecorded

\* A tool call is accepted only after the contract version was checked.
VersionCheckedBeforeTool == toolAccepted => versionOk

====
