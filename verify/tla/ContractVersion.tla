---- MODULE ContractVersion ----
\* startEvaluation compares config.version to EVALUATION_VERSION.
\* createHttpServer checks x-galore-contract-version (or body contractVersion) before serving.
\* An explicit version other than 1 or 0.1.0-eval.1 is refused.
\* A missing version is accepted unless GALORE_REQUIRE_CONTRACT_VERSION is set (Require).
\* ContractVersion.cfg: every accepted call had its version checked. Holds in both modes.
\* ContractVersionRequired.cfg: with Require, every accepted call presented a version. Holds.
\* ContractVersionDefault.cfg: the same promise without Require. TLC must find the missing-version call;
\* check-distributed.sh fails if it ever holds, so the transition default is never reported as enforced.

CONSTANT Require

VARIABLES opened, accepted, versionOk, presented

vars == <<opened, accepted, versionOk, presented>>

Init ==
  /\ opened = FALSE
  /\ accepted = FALSE
  /\ versionOk = FALSE
  /\ presented = FALSE

OpenDirectory ==
  /\ versionOk' = TRUE
  /\ opened' = TRUE
  /\ UNCHANGED <<accepted, presented>>

McpPostVersioned ==
  /\ accepted = FALSE
  /\ accepted' = TRUE
  /\ versionOk' = TRUE
  /\ presented' = TRUE
  /\ UNCHANGED opened

McpPostMissing ==
  /\ accepted = FALSE
  /\ ~Require
  /\ accepted' = TRUE
  /\ versionOk' = TRUE
  /\ presented' = FALSE
  /\ UNCHANGED opened

McpReject ==
  /\ accepted = FALSE
  /\ versionOk' = TRUE
  /\ UNCHANGED <<opened, accepted, presented>>

Next == OpenDirectory \/ McpPostVersioned \/ McpPostMissing \/ McpReject

Spec == Init /\ [][Next]_vars

EveryAcceptedRequestCheckedTheVersion == accepted => versionOk

EveryAcceptedRequestPresentedAVersion == accepted => presented

====
