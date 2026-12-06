---- MODULE EndToEnd ----
EXTENDS Integers
\* One account, one order. Actions are the Rust core and the book around it.
\* LimitDecision is gate_core::limit_decision.
\* Evaluate is gate_core::evaluate.
\* ReportFill is the booked-fill rule in Runner.applyBrokerOrder.

CONSTANTS Broken

VARIABLES phase, halted, outcome, booked, prev

vars == <<phase, halted, outcome, booked, prev>>

Init ==
  /\ phase = "unsigned"
  /\ halted = FALSE
  /\ outcome = "none"
  /\ booked = 0
  /\ prev = 0

Draft ==
  /\ phase = "unsigned"
  /\ phase' = "pending"
  /\ UNCHANGED <<halted, outcome, booked, prev>>

Sign ==
  /\ phase = "pending"
  /\ phase' = "active"
  /\ UNCHANGED <<halted, outcome, booked, prev>>

Revoke ==
  /\ phase \in {"pending", "active"}
  /\ phase' = "revoked"
  /\ outcome' = "none"
  /\ UNCHANGED <<halted, booked, prev>>

Halt ==
  /\ phase = "active"
  /\ halted' = TRUE
  /\ outcome' = "none"
  /\ UNCHANGED <<phase, booked, prev>>

Allowed == phase = "active" /\ halted = FALSE

LimitDecision ==
  /\ outcome' = IF \/ Broken
                   \/ Allowed
                THEN "pass"
                ELSE "block"
  /\ UNCHANGED <<phase, halted, booked, prev>>

Evaluate ==
  /\ outcome' = IF Allowed THEN "watch" ELSE "inactive"
  /\ UNCHANGED <<phase, halted, booked, prev>>

ReportFill ==
  /\ prev' = booked
  /\ booked' = IF booked = 0 THEN 1 ELSE booked
  /\ UNCHANGED <<phase, halted, outcome>>

Next ==
  \/ Draft
  \/ Sign
  \/ Revoke
  \/ Halt
  \/ LimitDecision
  \/ Evaluate
  \/ ReportFill

Spec == Init /\ [][Next]_vars

PassRequiresAnActiveMandate == outcome = "pass" => Allowed

BookedNeverShrinks == booked >= prev

====
