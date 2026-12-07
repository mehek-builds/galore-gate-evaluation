---- MODULE Evaluate ----
\* One engine.evaluate call. Hard-floor sale does not read the headline flag.
\* Off-session clears a sale in progress.

VARIABLES selling, news

vars == <<selling, news>>

Init == selling = "none" /\ news \in {TRUE, FALSE}

ToggleNews ==
  /\ news' = ~news
  /\ UNCHANGED selling

HardFloor ==
  /\ selling = "none"
  /\ selling' = "hard"
  /\ UNCHANGED news

OffSession ==
  /\ selling' = "none"
  /\ UNCHANGED news

Continue ==
  /\ selling # "none"
  /\ UNCHANGED vars

Next == ToggleNews \/ HardFloor \/ OffSession \/ Continue

Spec == Init /\ [][Next]_vars

SaleIsHardOrNone == selling \in {"none", "hard"}

====
