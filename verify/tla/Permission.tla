---- MODULE Permission ----
\* OrderGate.draft, sign, revokeMandate, halt, and the permission() check inside submit.
\* One action is one of those functions.

VARIABLES phase, halted, outcome

vars == <<phase, halted, outcome>>

Init ==
  /\ phase = "none"
  /\ halted = FALSE
  /\ outcome = "none"

Draft ==
  /\ phase = "none"
  /\ phase' = "pending"
  /\ UNCHANGED <<halted, outcome>>

Sign ==
  /\ phase = "pending"
  /\ phase' = "active"
  /\ UNCHANGED <<halted, outcome>>

Revoke ==
  /\ phase \in {"pending", "active"}
  /\ phase' = "revoked"
  /\ outcome' = "none"
  /\ UNCHANGED halted

Halt ==
  /\ phase = "active"
  /\ halted' = TRUE
  /\ outcome' = "none"
  /\ UNCHANGED phase

Submit ==
  /\ outcome' = IF phase = "active" /\ ~halted THEN "pass" ELSE "block"
  /\ UNCHANGED <<phase, halted>>

Next ==
  \/ Draft
  \/ Sign
  \/ Revoke
  \/ Halt
  \/ Submit

Spec == Init /\ [][Next]_vars

PassRequiresActive == outcome = "pass" => phase = "active" /\ ~halted

====
