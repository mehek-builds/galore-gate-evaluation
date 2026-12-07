---- MODULE EndToEnd ----
EXTENDS Integers
\* One account, one order. Actions are the Rust core and the book around it.
\* LimitDecision is gate_core::limit_decision.
\* Evaluate is gate_core::evaluate.
\* ReportFill is the booked-fill rule in Runner.applyBrokerOrder.

CONSTANTS Broken, DropShort

VARIABLES phase, halted, outcome, booked, prev, reported, short

vars == <<phase, halted, outcome, booked, prev, reported, short>>

Init ==
  /\ phase = "unsigned"
  /\ halted = FALSE
  /\ outcome = "none"
  /\ booked = 0
  /\ prev = 0
  /\ reported = 0
  /\ short = FALSE

Draft ==
  /\ phase = "unsigned"
  /\ phase' = "pending"
  /\ UNCHANGED <<halted, outcome, booked, prev, reported, short>>

Sign ==
  /\ phase = "pending"
  /\ phase' = "active"
  /\ UNCHANGED <<halted, outcome, booked, prev, reported, short>>

Revoke ==
  /\ phase \in {"pending", "active"}
  /\ phase' = "revoked"
  /\ outcome' = "none"
  /\ UNCHANGED <<halted, booked, prev, reported, short>>

Halt ==
  /\ phase = "active"
  /\ halted' = TRUE
  /\ outcome' = "none"
  /\ UNCHANGED <<phase, booked, prev, reported, short>>

Allowed == phase = "active" /\ halted = FALSE

LimitDecision ==
  /\ outcome' = IF \/ Broken
                   \/ Allowed
                THEN "pass"
                ELSE "block"
  /\ UNCHANGED <<phase, halted, booked, prev, reported, short>>

Evaluate ==
  /\ outcome' = IF Allowed THEN "watch" ELSE "inactive"
  /\ UNCHANGED <<phase, halted, booked, prev, reported, short>>

\* reported is 1..2. 2 is the whole order. A smaller filled report is short.
\* DropShort is the runner return that leaves those shares unbooked.
ReportFill ==
  /\ reported' \in 1..2
  /\ short' = (reported' < 2)
  /\ prev' = booked
  /\ IF DropShort /\ reported' < 2
     THEN booked' = booked
     ELSE booked' = IF reported' < booked THEN booked ELSE reported'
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

ShortFillIsBooked == short => booked >= reported

====
