#!/usr/bin/env bash
# Manual verification flow from the case. Usage: scripts/verify.sh [baseUrl]
set -euo pipefail
A=${1:-http://localhost:8080}
U="verify-$(date +%s)"
post() { curl -s -w ' HTTP %{http_code}\n' -XPOST "$A/v1/jobs" -H "X-User-Id: $U" -H 'Content-Type: application/json' -H "Idempotency-Key: $1" -d "$2"; }
jid() { sed -n 's/.*"jobId":"\([^"]*\)".*/\1/p'; }
status() { curl -s "$A/v1/jobs/$1" -H "X-User-Id: $U"; echo; }
balance() { curl -s "$A/internal/users/$U/credits"; echo; }

echo "== grant 10";              curl -s -XPOST "$A/internal/users/$U/credits" -H "Idempotency-Key: g-$RANDOM" -H 'Content-Type: application/json' -d '{"amount":100}' >/dev/null
curl -s -XPOST "$A/internal/users/$U/credits" -H "Idempotency-Key: g-$RANDOM" -H 'Content-Type: application/json' -d '{"amount":-90}' ; echo " (negative grant rejected)"
# Use a fresh user with exactly 10 credits for the balance checks
U="$U-a"; curl -s -XPOST "$A/internal/users/$U/credits" -H "Idempotency-Key: g-$RANDOM" -H 'Content-Type: application/json' -d '{"amount":10}'; echo
echo "== summary merhaba";       R=$(post k1 '{"type":"summary","input":"merhaba"}'); echo "$R"; J=$(echo "$R" | jid)
sleep 1.5; status "$J"; balance
echo "== same key + body";       post k1 '{"type":"summary","input":"merhaba"}'; balance
echo "== same key, other body";  post k1 '{"type":"summary","input":"başka"}'
echo "== fail deneme";           J=$(post k2 '{"type":"translate","input":"fail deneme"}' | jid); sleep 1; status "$J"; balance
echo "== flaky deneme (~4s)";    J=$(post k3 '{"type":"translate","input":"flaky deneme"}' | jid); sleep 5; status "$J"; balance
echo "== hang deneme (~33s)";    J=$(post k4 '{"type":"translate","input":"hang deneme"}' | jid); sleep 36; status "$J"; balance
echo "== 20 same input";         curl -s -XPOST "$A/internal/users/$U/credits" -H "Idempotency-Key: g-$RANDOM" -H 'Content-Type: application/json' -d '{"amount":200}' >/dev/null
for i in $(seq 1 20); do post "same-$i" '{"type":"summary","input":"  Aynı   GİRDİ  '"$U"' "}' >/dev/null & done; wait; sleep 4
curl -s "$A/v1/jobs?status=completed&limit=100" -H "X-User-Id: $U" | grep -o '"status":"completed"' | wc -l
echo "== 30 different jobs";     for i in $(seq 1 30); do post "diff-$i" '{"type":"translate","input":"metin '"$i $U"'"}' >/dev/null & done; wait
sleep 6; balance
echo "Check: docker compose logs worker | grep providerMaxInFlight | tail -1"
echo "== ledger audit (balance/reserved vs ledger, all users)"
docker compose exec -T api node dist/scripts/audit-ledger.js
