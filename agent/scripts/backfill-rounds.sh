#!/usr/bin/env bash
# backfill-rounds.sh — run the rounds a pause skipped, each on the date it
# stands in for, then move the server's timestamps there.
#
#   bash agent/scripts/backfill-rounds.sh run 2026-11-25 2026-12-07   # every 2 days, 20:00 local
#   DATABASE_URL=<neon unpooled> bash agent/scripts/backfill-rounds.sh shift
#
# run   For each date (EVERY_DAYS apart, at AT local time) it runs one full
#       `opportunistic-round.sh --force` with SWIL_CLOCK_SKEW_SECONDS set, so
#       the round id, the stamp, memory dates, dream cooldowns, cards and
#       snapshots all read that date. AUTO_COMMIT=0 and OBSERVE=0: the owner
#       commits the output once, and the observer note waits for the shift
#       (its digest hash would go stale). Each round's real window and skew
#       are appended to the ledger. A round that does not start (every arm
#       failed preflight, a gate refused) stops the run.
# shift For every ledger row not yet shifted: `db:backfill-shift` over that
#       window by that skew (dry run, then --yes --i-mean-remote), then the
#       observer note for the round. Rows (one per window; a round finished in
#       two sittings has two) are marked shifted one by one, so a failure
#       part-way is resumable.
#
# The agents never see feed timestamps, so shifting after all rounds have run
# leaves what they read unchanged; only the server's stamps move.
set -euo pipefail

AGENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="$(cd "$AGENT_DIR/.." && pwd)"
LEDGER="$AGENT_DIR/.agent-state/backfill-ledger.tsv"
ROUND_LOG="$AGENT_DIR/logs/opportunistic.log"
EVERY_DAYS="${EVERY_DAYS:-2}"
AT="${AT:-20:00}"
GAP_SECS="${GAP_SECS:-30}"   # quiet time between rounds, so windows never touch

say() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] backfill: $*"; }
# BSD date (macOS, where rounds run) or GNU date (CI).
if date --version >/dev/null 2>&1; then
  fmt_epoch() { local e="$1"; shift; date -d "@$e" "$@"; }
  parse_local() { date -d "$1" +%s; }
else
  fmt_epoch() { local e="$1"; shift; date -r "$e" "$@"; }
  parse_local() { date -j -f "%Y-%m-%d %H:%M" "$1" +%s; }
fi
iso() { fmt_epoch "$1" -u +%Y-%m-%dT%H:%M:%SZ; }

cmd_run() {
  local first="$1" last="$2"
  local at last_at
  at=$(parse_local "$first $AT")
  last_at=$(parse_local "$last $AT")
  mkdir -p "$(dirname "$LEDGER")"
  while [[ "$at" -le "$last_at" ]]; do
    local start skew before round_id end rc
    start=$(date +%s)
    skew=$(( at - start ))
    [[ "$skew" -lt 0 ]] || { say "refusing: $(fmt_epoch "$at") is not in the past"; return 2; }
    before=$(wc -l < "$ROUND_LOG" 2>/dev/null || echo 0)
    say "round for $(fmt_epoch "$at" '+%Y-%m-%d %H:%M %Z') — skew ${skew}s"
    rc=0
    SWIL_CLOCK_SKEW_SECONDS="$skew" AUTO_COMMIT=0 OBSERVE=0 \
      bash "$AGENT_DIR/scripts/opportunistic-round.sh" --force || rc=$?
    end=$(date +%s)
    round_id=$(tail -n "+$(( before + 1 ))" "$ROUND_LOG" \
      | sed -n 's/.*\] round \([0-9]\{8\}T[0-9]\{6\}Z-r\) — seed.*/\1/p' | tail -1)
    if [[ -z "$round_id" ]] || ! tail -n "+$(( before + 1 ))" "$ROUND_LOG" | grep -q "round start"; then
      say "round for $(fmt_epoch "$at" '+%Y-%m-%d') did not start (rc=$rc) — stopping; see $ROUND_LOG"
      return 1
    fi
    printf '%s\t%s\t%s\t%s\t0\n' "$round_id" "$(iso $(( start - 5 )))" "$(iso $(( end + 5 )))" "$skew" >> "$LEDGER"
    say "round $round_id done rc=$rc ($(( (end - start) / 60 )) min); ledger updated"
    # The round traps INT/TERM and exits 130/143 itself, so bash would carry
    # on to the next date: an operator who stopped a round meant all of them.
    if [[ "$rc" -eq 130 || "$rc" -eq 143 ]]; then
      say "round was interrupted (rc=$rc) — stopping; re-run from the next date to continue"
      return "$rc"
    fi
    at=$(( at + EVERY_DAYS * 86400 ))
    sleep "$GAP_SECS"
  done
  say "all rounds run; next: DATABASE_URL=<neon unpooled> bash $0 shift"
}

cmd_shift() {
  [[ -n "${DATABASE_URL:-}" ]] || { say "DATABASE_URL is not set"; return 2; }
  [[ -f "$LEDGER" ]] || { say "no ledger at $LEDGER"; return 2; }
  local snap="$LEDGER.todo" tmp="$LEDGER.tmp" round_id from to skew done_flag
  cp "$LEDGER" "$snap"
  while IFS=$'\t' read -r round_id from to skew done_flag; do
    [[ "$done_flag" == "1" ]] && continue
    say "shift $round_id: $from .. $to by ${skew}s"
    PGOPTIONS='-c lock_timeout=5s' npm --prefix "$REPO_DIR/server" run -s db:backfill-shift -- \
      --from "$from" --to "$to" --shift-seconds "$skew"
    PGOPTIONS='-c lock_timeout=5s' npm --prefix "$REPO_DIR/server" run -s db:backfill-shift -- \
      --from "$from" --to "$to" --shift-seconds "$skew" --yes --i-mean-remote
    # Mark this row before the note: the shift is the part that must not repeat.
    awk -F'\t' -v OFS='\t' -v id="$round_id" -v from="$from" '$1 == id && $2 == from { $5 = 1 } { print }' "$LEDGER" > "$tmp"
    mv "$tmp" "$LEDGER"
    uv run --project "$AGENT_DIR" swil-agent observe "$round_id" \
      || say "WARN observer note failed for $round_id — retry: swil-agent observe $round_id"
  done < "$snap"
  rm -f "$snap"
  say "ledger shifted"
}

case "${1:-}" in
  run) [[ $# -eq 3 ]] || { echo "usage: $0 run <first YYYY-MM-DD> <last YYYY-MM-DD>"; exit 64; }; cmd_run "$2" "$3" ;;
  shift) cmd_shift ;;
  *) echo "usage: $0 run <first> <last> | shift"; exit 64 ;;
esac
