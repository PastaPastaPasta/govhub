#!/usr/bin/env bash
# Notify when a container on this host turns unhealthy (a bridge whose Core tip went stale, dashd, relay, issuer, ...)
# and again when it recovers. Run it from cron every minute; it only sends on a change.
#
# Usage: deploy/scripts/health-alert.sh
#   ALERT_URL       where to POST. An ntfy topic URL takes the plain-text body; Slack and Discord webhooks need ALERT_FORMAT=json.
#   ALERT_URL_FILE  file holding ALERT_URL instead (default: deploy/secrets/alert_url), so the URL stays out of crontab
#   ALERT_FORMAT    text (default) or json ({"text": ..., "content": ...}, read by Slack and Discord)
#   ALERT_STATE     file remembering which containers were unhealthy (default: /var/lib/govhub/health-alert.state)
#   ALERT_FILTER    extended regex on container names to watch (default: every container with a health check)
# Exits non-zero when Docker or the notification fails; the state is then kept, so the next run retries.
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
URL_FILE="${ALERT_URL_FILE:-$DEPLOY_DIR/secrets/alert_url}"
URL="${ALERT_URL:-}"
if [ -z "$URL" ] && [ -r "$URL_FILE" ]; then
  URL="$(tr -d '[:space:]' < "$URL_FILE")"
fi
[ -n "$URL" ] || { echo "health-alert: set ALERT_URL or write it to $URL_FILE" >&2; exit 2; }
FORMAT="${ALERT_FORMAT:-text}"
STATE="${ALERT_STATE:-/var/lib/govhub/health-alert.state}"
FILTER="${ALERT_FILTER:-.}"

send() {
  local msg="$1"
  if [ "$FORMAT" = json ]; then
    local esc
    esc="$(printf '%s' "$msg" | tr '\t\r' '  ' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | awk 'NR > 1 { printf "\\n" } { printf "%s", $0 }')"
    curl -fsS -m 15 -H 'Content-Type: application/json' --data-binary "{\"text\":\"$esc\",\"content\":\"$esc\"}" "$URL" > /dev/null
  else
    curl -fsS -m 15 -H "Content-Type: text/plain" -H "Title: govhub on $(hostname)" --data-binary "$msg" "$URL" > /dev/null
  fi
}

unhealthy="$(docker ps --filter health=unhealthy --format '{{.Names}}')" || { echo "health-alert: docker is not answering" >&2; exit 1; }
now="$(printf '%s\n' "$unhealthy" | grep -E -- "$FILTER" | sort || true)"
mkdir -p "$(dirname "$STATE")"
[ -f "$STATE" ] || : > "$STATE"
before="$(sort "$STATE")"

msg=""
for name in $(comm -13 <(echo "$before") <(echo "$now")); do
  last="$(docker inspect --format '{{range .State.Health.Log}}{{.Output}}{{"\n"}}{{end}}' "$name" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 1 || true)"
  msg+="UNHEALTHY $name${last:+: $last}"$'\n'
done
for name in $(comm -23 <(echo "$before") <(echo "$now")); do
  msg+="recovered $name"$'\n'
done
[ -n "$msg" ] || exit 0

send "govhub on $(hostname): ${msg%$'\n'}"
printf '%s\n' "$now" | grep -v '^$' > "$STATE.tmp" || true
mv "$STATE.tmp" "$STATE"
printf '%s' "$msg"
