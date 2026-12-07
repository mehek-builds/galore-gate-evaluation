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

echo "== invariants =="
tlc verify/tla/Distributed.holds.cfg || exit 1
tlc verify/tla/Distributed.stale.cfg || exit 1
tlc verify/tla/Distributed.evidence.cfg || exit 1
tlc verify/tla/Distributed.refusal.cfg || exit 1
tlc verify/tla/Distributed.version.cfg || exit 1

must_fail() {
  local cfg="$1" inv="$2" out
  out="$(mktemp)"
  if tlc "$cfg" >"$out" 2>&1; then
    echo "model weakened: $cfg held, so $inv cannot catch the gap it guards" >&2
    cat "$out" >&2; rm -f "$out"; exit 1
  fi
  grep -q "Invariant $inv is violated" "$out" || { echo "$cfg failed for another reason" >&2; cat "$out" >&2; rm -f "$out"; exit 1; }
  echo "== $cfg violated $inv, as the mutant should =="
  rm -f "$out"
}

echo "== mutants: each invariant catches the gap it guards =="
must_fail verify/tla/Distributed.mutant-revoke_unlocked.cfg NoForwardUnderStaleAuthority
must_fail verify/tla/Distributed.mutant-audit_gap_untold.cfg ForwardedOrderHasEvidence
must_fail verify/tla/Distributed.mutant-refusal_gap_untold.cfg EveryRefusalIsRecorded

contract() {
  "$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers 1 -config "$1" verify/tla/ContractVersion.tla
}

echo "== contract version =="
contract verify/tla/ContractVersion.cfg || exit 1
contract verify/tla/ContractVersionRequired.cfg || exit 1
out="$(mktemp)"
if contract verify/tla/ContractVersionDefault.cfg >"$out" 2>&1; then
  echo "model weakened: ContractVersionDefault.cfg held, but the default accepts a missing version" >&2
  cat "$out" >&2
  rm -f "$out"
  exit 1
fi
grep -q "Invariant EveryAcceptedRequestPresentedAVersion is violated" "$out" || { echo "ContractVersionDefault.cfg failed for another reason" >&2; cat "$out" >&2; rm -f "$out"; exit 1; }
echo "== ContractVersionDefault.cfg violated, as the default does: a call with no version is accepted =="
rm -f "$out"

echo "== gate replay =="
npx vitest run test/verify-end-to-end.test.ts
