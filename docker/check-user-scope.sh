#!/usr/bin/env bash
# Calls the running Worker with two developer keys and checks that each one
# only sees its own users' data. Runs every check, then exits 1 if any failed.
set -u
API="${API:-http://worker:8787}"
DB="${DB:-http://supabase:54321}"
A="Authorization: Bearer cnr_docker_dev_a"
B="Authorization: Bearer cnr_docker_dev_b"
J="Content-Type: application/json"
fails=0

check() { # name, expected, actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (expected $2, got $3)"; fails=$((fails + 1)); fi
}
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
count() { curl -s "$@" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const b=JSON.parse(s);console.log(Array.isArray(b.data)?b.data.length:-1)})'; }
field() { curl -s "${@:2}" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const b=JSON.parse(s);const d=Array.isArray(b.data)?b.data[0]:b.data;console.log(d?.$1)})"; }

echo "Waiting for the Worker..."
for i in $(seq 1 90); do curl -s -m 3 "$API/" >/dev/null && break; sleep 1; done

echo "-- favorites"
check "A saves a favorite"            200 "$(status -X POST "$API/favorites" -H "$A" -H "$J" -d '{"user_id":"alice","resource_type":"food","resource_id":1}')"
check "A reads it back"               1   "$(count "$API/favorites?user_id=alice" -H "$A")"
check "A gets its own user_id back"   alice "$(field user_id "$API/favorites?user_id=alice" -H "$A")"
check "B with same user_id sees none" 0   "$(count "$API/favorites?user_id=alice" -H "$B")"
check "no key is refused"             401 "$(status "$API/favorites?user_id=alice")"
check "too long user_id is refused"   400 "$(status "$API/favorites?user_id=$(printf 'x%.0s' $(seq 1 201))" -H "$A")"

echo "-- history"
check "A logs a view"                 200 "$(status -X POST "$API/history" -H "$A" -H "$J" -d '{"user_id":"bob","resource_type":"food","resource_id":2}')"
check "A reads it back"               1   "$(count "$API/history?user_id=bob" -H "$A")"
check "B sees none"                   0   "$(count "$API/history?user_id=bob" -H "$B")"

echo "-- food log"
ID=$(curl -s -X POST "$API/log" -H "$A" -H "$J" -d '{"user_id":"carol","meal_type":"lunch","calories":450,"entry_date":"2026-11-10"}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).data.id))')
check "A reads entry by id"           200 "$(status "$API/log/$ID" -H "$A")"
check "B gets 404 for A's entry"      404 "$(status "$API/log/$ID" -H "$B")"
check "B cannot delete A's entry"     404 "$(status -X DELETE "$API/log/$ID?user_id=carol" -H "$B")"
check "B's summary is empty"          0   "$(curl -s "$API/log/summary?user_id=carol&date=2026-11-10" -H "$B" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).data.total_calories))')"
check "A's summary counts the meal"   450 "$(curl -s "$API/log/summary?user_id=carol&date=2026-11-10" -H "$A" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).data.total_calories))')"

echo "-- what was stored"
check "stored ids carry the owner"    true "$(curl -s "$DB/_dump" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s);const ids=[...t.favorites,...t.view_history,...t.food_log_entries].map(r=>r.user_id);console.log(ids.length>0&&ids.every(i=>i.startsWith("u:dev-a:")))})')"

echo
if [ "$fails" -eq 0 ]; then echo "All checks passed."; else echo "$fails check(s) failed."; exit 1; fi
