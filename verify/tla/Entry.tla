---- MODULE Entry ----
EXTENDS Integers
\* OrderGate.decide: the first submit allocates one order; a retry of the same event id does not send again.
\* FirstSubmit is the path that reaches submitLimitBuy. Retry is the EVENT_ALREADY_ALLOCATED return.

VARIABLES allocated, sends

vars == <<allocated, sends>>

Init == allocated = FALSE /\ sends = 0

FirstSubmit ==
  /\ ~allocated
  /\ allocated' = TRUE
  /\ sends' = sends + 1

Retry ==
  /\ allocated
  /\ UNCHANGED vars

Next == FirstSubmit \/ Retry

Spec == Init /\ [][Next]_vars

AtMostOneBrokerSend == sends <= 1

====
