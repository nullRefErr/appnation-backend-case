#!/usr/bin/env bash
# Verification flow from the case brief, against the running stack (docker compose up).
# Usage: scripts/verify.sh [baseUrl]
# Every run uses fresh users and inputs (run id suffix), so results never come from the 1h
# result cache of an earlier run and the flaky job always shows its 3 attempts.
set -euo pipefail
A=${1:-http://localhost:8080}
RUN=$(date +%s)
U="verify-$RUN"

grant() { curl -s -XPOST "$A/internal/users/$1/credits" -H "Idempotency-Key: g-$RUN-$RANDOM" -H 'Content-Type: application/json' -d "{\"amount\":$2}"; echo; }
post() { curl -s -w ' HTTP %{http_code}\n' -XPOST "$A/v1/jobs" -H "X-User-Id: $1" -H 'Content-Type: application/json' -H "Idempotency-Key: $2" -d "$3"; }
jid() { sed -n 's/.*"jobId":"\([^"]*\)".*/\1/p'; }
status() { curl -s "$A/v1/jobs/$1" -H "X-User-Id: $U"; echo; }
balance() { curl -s "$A/internal/users/$1/credits"; echo; }
completed() { curl -s "$A/v1/jobs?status=completed&limit=100" -H "X-User-Id: $1" | grep -o '"status":"completed"' | wc -l | tr -d ' '; }

echo "== invalid grant is rejected (expect 400)"
curl -s -w ' HTTP %{http_code}\n' -XPOST "$A/internal/users/$U/credits" -H "Idempotency-Key: g-$RUN-neg" -H 'Content-Type: application/json' -d '{"amount":-90}'

echo "== grant 10 credits";              grant "$U" 10
echo "== summary merhaba (expect 202, completed, balance 7)"
R=$(post "$U" k1 "{\"type\":\"summary\",\"input\":\"merhaba $RUN\"}"); echo "$R"; J=$(echo "$R" | jid)
sleep 1.5; status "$J"; balance "$U"
echo "== same key + body (expect same jobId, balance 7)"; post "$U" k1 "{\"type\":\"summary\",\"input\":\"merhaba $RUN\"}"; balance "$U"
echo "== same key, other body (expect 422)";             post "$U" k1 "{\"type\":\"summary\",\"input\":\"başka $RUN\"}"
echo "== fail deneme (expect failed, refunded)";      J=$(post "$U" k2 "{\"type\":\"translate\",\"input\":\"fail deneme $RUN\"}" | jid); sleep 1.5; status "$J"; balance "$U"
echo "== flaky deneme (~4s, expect completed after 3 attempts)"; J=$(post "$U" k3 "{\"type\":\"translate\",\"input\":\"flaky deneme $RUN\"}" | jid); sleep 5; status "$J"; balance "$U"
echo "   worker log, attempts for this job: $(docker compose logs --no-log-prefix worker 2>&1 | grep "$J" | grep -c '"msg":"attempt started"')"
echo "== hang deneme (~33s, expect failed after 3 timeouts, refunded)"; J=$(post "$U" k4 "{\"type\":\"translate\",\"input\":\"hang deneme $RUN\"}" | jid); sleep 36; status "$J"; balance "$U"

U20="$U-same"; grant "$U20" 60 >/dev/null
echo "== 20 jobs, same input at once (expect 20 completed, provider called once)"
for i in $(seq 1 20); do post "$U20" "same-$i" "{\"type\":\"summary\",\"input\":\"  Aynı   GİRDİ  $RUN \"}" >/dev/null & done; wait; sleep 4
echo "   completed: $(completed "$U20") / 20"; balance "$U20"

U30="$U-diff"; grant "$U30" 30 >/dev/null
echo "== 30 different jobs (expect max concurrent provider calls <= 4)"
for i in $(seq 1 30); do post "$U30" "diff-$i" "{\"type\":\"translate\",\"input\":\"metin $i $RUN\"}" >/dev/null & done; wait; sleep 6
echo "   completed: $(completed "$U30") / 30"; balance "$U30"
echo "   max providerMaxInFlight in worker log: $(docker compose logs --no-log-prefix worker 2>&1 | grep -o '"providerMaxInFlight":[0-9]*' | cut -d: -f2 | sort -n | tail -1)"

echo "== ledger audit (balance/reserved vs ledger, all users; expect drifting 0)"
docker compose exec -T api node dist/scripts/audit-ledger.js
