---- MODULE InFlight ----
\* OrderGate.permission broker-binding check, and submit while a mandate is revoked.
\* SetBroker is Store.setBroker. Revoke is OrderGate.revokeMandate. Submit is OrderGate.submit.

VARIABLES binding, revoked, outcome

vars == <<binding, revoked, outcome>>

Init ==
  /\ binding = "same"
  /\ revoked = FALSE
  /\ outcome = "none"

SetBroker ==
  /\ binding' = "changed"
  /\ outcome' = "none"
  /\ UNCHANGED revoked

Revoke ==
  /\ revoked' = TRUE
  /\ outcome' = "none"
  /\ UNCHANGED binding

Submit ==
  /\ outcome' = IF binding = "same" /\ ~revoked THEN "pass" ELSE "block"
  /\ UNCHANGED <<binding, revoked>>

Next == SetBroker \/ Revoke \/ Submit

Spec == Init /\ [][Next]_vars

PassRequiresCurrentAuthority == outcome = "pass" => binding = "same" /\ ~revoked

====
