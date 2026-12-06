---- MODULE FillBook ----
EXTENDS Integers
\* Runner.applyBrokerOrder. A smaller broker snapshot does not reduce the booked fill.

VARIABLES booked, prev

vars == <<booked, prev>>

Init == booked = 0 /\ prev = 0

Report ==
  /\ prev' = booked
  /\ \/ booked' = booked
     \/ (booked < 3 /\ booked' = booked + 1)

Next == Report

Spec == Init /\ [][Next]_vars

BookedNeverShrinks == booked >= prev

====
