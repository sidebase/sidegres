#!/usr/bin/env bash
# kill -9 the server under write load, restart, check integrity. Uses a throwaway data directory.
# Env: CRASH_PORT (default 54420), CRASH_ROUNDS (default 10), CRASH_ARGS (extra `start` flags, e.g. --no-sync-commit).
set -u
cd "$(dirname "$0")/.."
PORT=${CRASH_PORT:-54420}
ROUNDS=${CRASH_ROUNDS:-10}
D=test/.tmp/crash
rm -rf "$D"
mkdir -p "$D"
P="psql -h 127.0.0.1 -p $PORT -U postgres -d postgres -qAt"

start() {
  # shellcheck disable=SC2086
  node src/cli/main.ts start --dir "$D/home" --data-dir "$D/data" --port "$PORT" --host 127.0.0.1 \
    --no-interactive --log-level warn ${CRASH_ARGS:-} >>"$D/db.log" 2>&1 &
  echo $! >"$D/pid"
  for _ in $(seq 1 300); do
    pg_isready -h 127.0.0.1 -p "$PORT" -q && return 0
    kill -0 "$(cat "$D/pid")" 2>/dev/null || break
    sleep 0.1
  done
  echo "START FAILED: $(tail -3 "$D/db.log")"
  return 1
}

uptime
start || exit 1
$P -c "create table crash_seed (id int primary key, touched timestamptz)" \
  -c "insert into crash_seed select g, null from generate_series(1, 1000) g" \
  -c "create table crash_counter (id int primary key, n int not null)" \
  -c "insert into crash_counter values (1, 0)" \
  -c "create table crash_test (id serial primary key, round int, payload text)" \
  -c "checkpoint" || exit 1

fail=0
for round in $(seq 1 "$ROUNDS"); do
  # 2 writers with single inserts, 2 with 200-row transactions that also update the seed table and the counter
  for _ in 1 2; do (while :; do $P -c "insert into crash_test (round, payload) values ($round, repeat('x', 500))" 2>/dev/null || break; done) & done
  for _ in 1 2; do (while :; do $P -c "begin; insert into crash_test (round, payload) select $round, repeat('y', 500) from generate_series(1, 200); update crash_seed set touched = now() where id = (random() * 999)::int + 1; update crash_counter set n = n + 1 where id = 1; commit" 2>/dev/null || break; done) & done
  sleep "$(((RANDOM % 3) + 1)).$((RANDOM % 9))"
  kill -9 "$(cat "$D/pid")"
  wait 2>/dev/null
  s=$(date +%s%N)
  start || { fail=1; break; }
  ms=$((($(date +%s%N) - s) / 1000000))
  rows=$($P -c "select count(*) from crash_test")
  partial=$($P -c "select count(*) from (select round from crash_test where payload like 'y%' group by round having count(*) % 200 <> 0) t")
  seed=$($P -c "select count(*) from crash_seed")
  # Each committed 200-row transaction also incremented the counter once.
  counter=$($P -c "select (select n from crash_counter where id = 1) = (select count(*) / 200 from crash_test where payload like 'y%')")
  echo "round $round: restart ${ms}ms rows=$rows partial_tx_rounds=$partial seed_rows=$seed counter_matches=$counter"
  [ "$partial" = 0 ] && [ "$seed" = 1000 ] && [ "$counter" = t ] && [ "${rows:-0}" -gt 0 ] || fail=1
done
if $P -c "vacuum" && $P -c "reindex table crash_test" && $P -c "reindex table crash_seed" && $P -c "reindex table crash_counter"; then
  echo "vacuum+reindex ok"
else
  fail=1
fi
kill "$(cat "$D/pid")"
wait 2>/dev/null
uptime
echo "CRASH-TEST fail=$fail"
exit "$fail"
