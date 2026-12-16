#!/usr/bin/env bash
# Notify when a container on this host turns unhealthy (a bridge whose Core tip went stale, dashd, relay, issuer, ...)
# and again when it is healthy again, stopped or gone. Run it from cron every minute; it only sends on a change.
#
# Usage: deploy/scripts/health-alert.sh
#   ALERT_URL       where to POST. An ntfy topic URL takes the plain-text body; Slack and Discord webhooks need ALERT_FORMAT=json.
#   ALERT_URL_FILE  file holding ALERT_URL instead (default: deploy/secrets/alert_url), so the URL stays out of crontab
#   ALERT_FORMAT    text (default) or json ({"text": ..., "content": ...}, read by Slack and Discord)
#   ALERT_STATE     file remembering which containers were unhealthy (default: /var/lib/govhub/health-alert.state)
#   ALERT_FILTER    extended regex on container names to watch (default: every container with a health check)
# Needs curl, jq, flock, timeout and docker. Exits non-zero when Docker or the notification fails; the state is then kept, so the next run retries.
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
URL_FILE="${ALERT_URL_FILE:-$DEPLOY_DIR/secrets/alert_url}"
URL="${ALERT_URL:-}"
if [ -z "$URL" ] && [ -r "$URL_FILE" ]; then
  URL="$(tr -d '[:space:]' < "$URL_FILE")"
fi
[ -n "$URL" ] || { echo "health-alert: set ALERT_URL or write it to $URL_FILE" >&2; exit 2; }
case "$URL" in *[[:space:]\"\\]*) echo "health-alert: the alert URL must not contain spaces, quotes or backslashes" >&2; exit 2 ;; esac
for tool in curl jq flock timeout docker; do
  command -v "$tool" > /dev/null || { echo "health-alert: needs $tool" >&2; exit 2; }
done
FORMAT="${ALERT_FORMAT:-text}"
STATE="${ALERT_STATE:-/var/lib/govhub/health-alert.state}"
FILTER="${ALERT_FILTER:-.}"

mkdir -p "$(dirname "$STATE")"
exec 9> "$STATE.lock"
flock -n 9 || exit 0

dock() { timeout 30 docker "$@"; }

send() {
  local msg body
  msg="$(printf '%s' "$1" | tr '\t\r' '  ' | tr -d '\000-\010\013\014\016-\037\177')"
  if [ "$FORMAT" = json ]; then
    body="$(jq -cn --arg m "$msg" '{text: $m, content: $m}')"
    set -- -H 'Content-Type: application/json'
  else
    body="$msg"
    set -- -H 'Content-Type: text/plain' -H "Title: govhub on $(hostname)"
  fi
  printf 'url = "%s"\n' "$URL" | curl -fsS -m 15 -K - "$@" --data-binary "$body" > /dev/null
}

unhealthy="$(dock ps --filter health=unhealthy --format '{{.Names}}')" || { echo "health-alert: docker is not answering" >&2; exit 1; }
rc=0
now="$(printf '%s\n' "$unhealthy" | grep -E -- "$FILTER")" || rc=$?
[ "$rc" -le 1 ] || { echo "health-alert: ALERT_FILTER is not a valid regex: $FILTER" >&2; exit 2; }
now="$(printf '%s\n' "$now" | grep -v '^$' | sort || true)"
[ -f "$STATE" ] || : > "$STATE"
before="$(sort "$STATE")"

msg=""
for name in $(comm -13 <(echo "$before") <(echo "$now")); do
  last="$(dock inspect --format '{{json .State.Health}}' "$name" 2>/dev/null \
    | jq -r '(.Log // []) | last | .Output // "" | split("\n") | map(select(test("\\S"))) | first // "" | .[:300]' 2>/dev/null || true)"
  msg+="UNHEALTHY $name${last:+: $last}"$'\n'
done
for name in $(comm -23 <(echo "$before") <(echo "$now")); do
  rc=0
  status="$(dock inspect --format '{{.State.Status}} {{with .State.Health}}{{.Status}}{{end}}' "$name" 2>&1)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    case "$status" in
      *[Nn]"o such object"*) msg+="gone $name (removed while unhealthy)"$'\n'; continue ;;
      *) echo "health-alert: docker inspect $name failed: $status" >&2; exit 1 ;;
    esac
  fi
  status="${status##*$'\n'}" # the format's line; stderr warnings (a bad docker config) come before it
  case "$status" in
    "running unhealthy") now+=$'\n'"$name" ;; # still unhealthy (outside ALERT_FILTER, or turned unhealthy again since `docker ps`)
    "running healthy") msg+="recovered $name"$'\n' ;;
    "running starting") msg+="restarted $name (health check not passed yet)"$'\n' ;;
    "restarting "*) msg+="restarting $name (was unhealthy)"$'\n' ;;
    *) msg+="stopped $name (${status%% *}, was unhealthy)"$'\n' ;;
  esac
done
[ -n "$msg" ] || exit 0

# Discord refuses more than 2000 characters and ntfy more than 4096 bytes, and a refused message would be retried forever: whole
# lines up to 1900 bytes (cut in jq, so never inside a UTF-8 character), then how many lines were left out.
out="$(printf '%s' "govhub on $(hostname): ${msg%$'\n'}" | jq -Rrs '
  split("\n") as $l | [foreach $l[] as $x (0; . + ($x | utf8bytelength) + 1)] as $c | ([$c[] | select(. <= 1901)] | length) as $n
  | if $n == ($l | length) then $l | join("\n") else ($l[:$n] | join("\n")) + "\n... (+\($l | length - $n) more)" end')"
send "$out"
{ printf '%s\n' "$now" | grep -v '^$' || [ $? -eq 1 ]; } > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
printf '%s' "$msg"
