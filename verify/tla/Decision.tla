---- MODULE Decision ----

CONSTANTS Broken

VARIABLES
  signed, symbolOk, levelsOk, lossOk, buyingOk, live, outcome

vars == <<signed, symbolOk, levelsOk, lossOk, buyingOk, live, outcome>>

Init ==
  /\ signed = FALSE
  /\ symbolOk = FALSE
  /\ levelsOk = FALSE
  /\ lossOk = FALSE
  /\ buyingOk = FALSE
  /\ live = FALSE
  /\ outcome = "none"

Toggle(current) == current' = ~current

FlipSigned == Toggle(signed) /\ outcome' = "none" /\ UNCHANGED <<symbolOk, levelsOk, lossOk, buyingOk, live>>
FlipSymbol == Toggle(symbolOk) /\ outcome' = "none" /\ UNCHANGED <<signed, levelsOk, lossOk, buyingOk, live>>
FlipLevels == Toggle(levelsOk) /\ outcome' = "none" /\ UNCHANGED <<signed, symbolOk, lossOk, buyingOk, live>>
FlipLoss == Toggle(lossOk) /\ outcome' = "none" /\ UNCHANGED <<signed, symbolOk, levelsOk, buyingOk, live>>
FlipBuying == Toggle(buyingOk) /\ outcome' = "none" /\ UNCHANGED <<signed, symbolOk, levelsOk, lossOk, live>>
FlipLive == Toggle(live) /\ outcome' = "none" /\ UNCHANGED <<signed, symbolOk, levelsOk, lossOk, buyingOk>>

Allowed ==
  /\ signed
  /\ symbolOk
  /\ levelsOk
  /\ lossOk
  /\ buyingOk
  /\ ~live

Submit ==
  /\ outcome' = IF \/ Broken
                   \/ Allowed
                THEN "pass"
                ELSE "block"
  /\ UNCHANGED <<signed, symbolOk, levelsOk, lossOk, buyingOk, live>>

Next ==
  \/ FlipSigned
  \/ FlipSymbol
  \/ FlipLevels
  \/ FlipLoss
  \/ FlipBuying
  \/ FlipLive
  \/ Submit

Spec == Init /\ [][Next]_vars

PassRequiresEveryCheck == outcome = "pass" => Allowed

====
