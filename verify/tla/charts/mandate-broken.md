# Mandate

TLC reached 12 states and 26 steps. The chart draws 6 states and 12 arrows.
The chart does not draw 11 steps that stay in one chart state.

## ActiveAuthorization breaks
The shortest path has 1 step:
0. No permission
1. the gate considers an entry: No permission

## RevokeIsTerminal breaks
The shortest path has 3 steps:
0. No permission
1. the agent drafts a card: Waiting for the member
2. the member revokes: Revoked
3. the gate considers an entry: Revoked

## Rules that hold
NoDeadlock
