#!/usr/bin/env bash
# Consistent online backup for the native bridge archive. The bridge owns the SQLite connection,
# so use its backup command instead of copying the live database file.
set -euo pipefail

ETC_DIR=${GOVHUB_ETC_DIR:-/etc/govhub}
BACKUP_DIR=${GOVHUB_BACKUP_DIR:-/var/backups/govhub}
RETENTION_DAYS=${GOVHUB_BACKUP_RETENTION_DAYS:-14}
ENV_FILE="$ETC_DIR/govhub.env"

[ -r "$ENV_FILE" ] || { echo "error: cannot read $ENV_FILE" >&2; exit 1; }
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
SOURCE_DIR=${GOVHUB_SOURCE_DIR:?GOVHUB_SOURCE_DIR is missing from $ENV_FILE}
DB_PATH=${DB_PATH:?DB_PATH is missing from $ENV_FILE}
install -d -o govhub -g govhub -m 0700 "$BACKUP_DIR"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
out="$BACKUP_DIR/bridge-$stamp.sqlite"
runuser -u govhub -- env "$@" node "$SOURCE_DIR/services/bridge/bin/bridge.mjs" backup "$out"
chmod 0600 "$out"
find "$BACKUP_DIR" -type f -name 'bridge-*.sqlite' -mtime "+$RETENTION_DAYS" -delete
printf 'backup=%s\nsource=%s\n' "$out" "$DB_PATH"
