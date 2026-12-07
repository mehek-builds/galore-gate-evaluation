# Fill

TLC reached 16 states and 64 steps. The chart draws 4 states and 12 arrows.
The chart does not draw 16 steps that stay in one chart state.

## BookedNeverShrinks breaks
The shortest path has 2 steps:
0. Booked 0
1. a larger fill is booked: Booked 1
2. an older fill is ignored: Booked 0

## Rules that hold
NoDeadlock
