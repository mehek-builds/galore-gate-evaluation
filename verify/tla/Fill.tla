---- MODULE Fill ----
EXTENDS Integers

CONSTANTS Broken

VARIABLES booked, reported, prev

vars == <<booked, reported, prev>>

Init == booked = 0 /\ reported = 0 /\ prev = 0

\* A broker snapshot may move the reported fill anywhere in 0..3.
\* The book only accepts a report that does not go backwards, unless Broken.
Report ==
  /\ reported' \in 0..3
  /\ prev' = booked
  /\ IF Broken
     THEN booked' = reported'
     ELSE booked' = IF reported' < booked THEN booked ELSE reported'

Next == Report

Spec == Init /\ [][Next]_vars

BookedNeverShrinks == booked >= prev

====
