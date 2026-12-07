---- MODULE Fill ----
EXTENDS Integers

CONSTANTS Broken

VARIABLES booked, reported, prev, short

vars == <<booked, reported, prev, short>>

Init == booked = 0 /\ reported = 0 /\ prev = 0 /\ short = FALSE

\* A broker snapshot may move the reported fill anywhere in 0..3.
\* The book only accepts a report that does not go backwards, unless Broken.
Report ==
  /\ reported' \in 0..3
  /\ prev' = booked
  /\ short' = FALSE
  /\ IF Broken
     THEN booked' = reported'
     ELSE booked' = IF reported' < booked THEN booked ELSE reported'

\* status=filled and reported < order qty (3). The real runner books that delta.
\* Broken is the old return that leaves booked unchanged.
ShortFilled ==
  /\ reported' \in 1..2
  /\ prev' = booked
  /\ short' = TRUE
  /\ IF Broken
     THEN booked' = booked
     ELSE booked' = IF reported' < booked THEN booked ELSE reported'

Next == Report \/ ShortFilled

Spec == Init /\ [][Next]_vars

BookedNeverShrinks == booked >= prev

\* A short filled report books the shares the broker says were sold.
ShortFillIsBooked == short => booked >= reported

====
