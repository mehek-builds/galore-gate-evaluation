---- MODULE FillBook ----
EXTENDS Integers
\* Runner.applyBrokerOrder. A smaller broker snapshot does not reduce the booked fill.
\* A short filled report books the shares that were sold. DropShort is the old return
\* that left those shares unbooked.

CONSTANTS DropShort

VARIABLES booked, prev, reported, short

vars == <<booked, prev, reported, short>>

Init == booked = 0 /\ prev = 0 /\ reported = 0 /\ short = FALSE

Report ==
  /\ prev' = booked
  /\ short' = FALSE
  /\ UNCHANGED reported
  /\ \/ booked' = booked
     \/ (booked < 3 /\ booked' = booked + 1)

ShortFilled ==
  /\ reported' \in 1..2
  /\ prev' = booked
  /\ short' = TRUE
  /\ IF DropShort
     THEN booked' = booked
     ELSE booked' = IF reported' < booked THEN booked ELSE reported'

Next == Report \/ ShortFilled

Spec == Init /\ [][Next]_vars

BookedNeverShrinks == booked >= prev

ShortFillIsBooked == short => booked >= reported

====
