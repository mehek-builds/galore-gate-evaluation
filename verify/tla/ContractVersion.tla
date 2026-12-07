---- MODULE ContractVersion ----
\* startEvaluation compares config.version to EVALUATION_VERSION.
\* createHttpServer accepts POST /mcp with no contract version.
\* The invariant is the property we want. The code breaks it. Do not weaken this spec.

VARIABLES opened, accepted, versionOk

vars == <<opened, accepted, versionOk>>

Init ==
  /\ opened = FALSE
  /\ accepted = FALSE
  /\ versionOk = FALSE

OpenDirectory ==
  /\ versionOk' = TRUE
  /\ opened' = TRUE
  /\ UNCHANGED accepted

McpPost ==
  /\ accepted' = TRUE
  /\ UNCHANGED <<opened, versionOk>>

Next == OpenDirectory \/ McpPost

Spec == Init /\ [][Next]_vars

EveryAcceptedRequestCheckedTheVersion == accepted => versionOk

====
