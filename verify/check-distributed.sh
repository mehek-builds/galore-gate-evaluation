#!/bin/bash
# TLC 2.19, tla2tools.jar release v1.7.4. JAVA and TLA2TOOLS override the paths.
set -u
cd "$(dirname "$0")/.."
JAVA="${JAVA:-/usr/bin/java}"
JAR="${TLA2TOOLS:-/tmp/tla/tla2tools.jar}"
if [[ ! -f "$JAR" ]]; then
  echo "missing $JAR (tla2tools.jar v1.7.4)" >&2
  exit 1
fi

tlc() {
  "$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers 1 -config "$1" verify/tla/Distributed.tla
}

echo "== invariants that should hold =="
tlc verify/tla/Distributed.holds.cfg || exit 1

must_fail() {
  local cfg="$1"
  local out
  out="$(mktemp)"
  if tlc "$cfg" >"$out" 2>&1; then
    echo "model weakened: $cfg held" >&2
    cat "$out" >&2
    rm -f "$out"
    exit 1
  fi
  echo "== $cfg violated, as the code does =="
  grep -E "Invariant .* is violated|Error: The behavior|State [0-9]+:|/.+[A-Za-z]+" "$out" | head -n 80
  rm -f "$out"
}

must_fail verify/tla/Distributed.stale.cfg
must_fail verify/tla/Distributed.evidence.cfg
must_fail verify/tla/Distributed.refusal.cfg
must_fail verify/tla/Distributed.version.cfg

echo "== gate replay =="
npx vitest run test/verify-end-to-end.test.ts
