---- MODULE Mandate ----
EXTENDS Integers

CONSTANTS Broken

VARIABLES phase, halted, authorized

vars == <<phase, halted, authorized>>

Init ==
  /\ phase = "unsigned"
  /\ halted = FALSE
  /\ authorized = FALSE

Draft ==
  /\ phase = "unsigned"
  /\ phase' = "pending"
  /\ UNCHANGED <<halted, authorized>>

Sign ==
  /\ phase = "pending"
  /\ phase' = "active"
  /\ UNCHANGED <<halted, authorized>>

Revoke ==
  /\ phase \in {"pending", "active"}
  /\ phase' = "revoked"
  /\ halted' = halted
  /\ authorized' = FALSE

Halt ==
  /\ phase = "active"
  /\ halted' = TRUE
  /\ authorized' = FALSE
  /\ UNCHANGED phase

\* A standing authorization exists only while the mandate is active and not halted.
\* Broken drops the revoked and halted guards, which is the bug the check must catch.
Authorize ==
  /\ IF Broken
     THEN /\ authorized' = TRUE
          /\ UNCHANGED <<phase, halted>>
     ELSE /\ authorized' = (phase = "active" /\ halted = FALSE)
          /\ UNCHANGED <<phase, halted>>

Next ==
  \/ Draft
  \/ Sign
  \/ Revoke
  \/ Halt
  \/ Authorize

Spec == Init /\ [][Next]_vars

ActiveAuthorization == authorized => (phase = "active" /\ halted = FALSE)

RevokeIsTerminal == phase = "revoked" => ~authorized

====
