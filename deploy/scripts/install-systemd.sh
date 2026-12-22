#!/usr/bin/env bash
# Install the govhub stack directly on a Linux host. This is the Docker-free alternative to
# init.sh. It installs no daemon of its own: systemd supervises dashd and the Node services, while
# the distro's Apache serves the read-only API.
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_DIR="$(cd "$DEPLOY_DIR/.." && pwd)"
NETWORK=mainnet
DOMAIN=localhost
RELAY_DOMAIN=
ISSUER_DOMAIN=
DATA_DIR=/var/lib/govhub
ETC_DIR=/etc/govhub
HTTP_PORT=80
HTTPS_PORT=443
TLS_CERT=
TLS_KEY=
ENABLE_RELAY=0
ENABLE_ISSUER=0
CHECK_ONLY=0
NO_START=0
ENV_FILE="$ETC_DIR/govhub.env"

die() { echo "error: $*" >&2; exit 1; }
say() { echo "govhub: $*"; }
escape_sed() { printf '%s' "$1" | sed 's/[&|\\]/\\&/g'; }
usage() {
  sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# //'
  cat <<'EOF'

Options:
  --network NAME              mainnet, testnet, or regtest (default mainnet)
  --source-dir DIR            checked-out govhub tree (default: repository root)
  --domain NAME               Apache ServerName (default localhost)
  --relay-domain NAME         optional relay hostname (default relay.DOMAIN)
  --issuer-domain NAME        optional issuer hostname (default issuer.DOMAIN)
  --data-dir DIR              state directory (default /var/lib/govhub)
  --etc-dir DIR               config and secrets directory (default /etc/govhub)
  --tls-cert FILE --tls-key FILE
                              enable Apache HTTPS with an existing certificate
  --enable-relay              install and enable the relay unit
  --enable-issuer             install and enable the issuer unit
  --check                     validate prerequisites without changing the host
  --no-start                  install files but do not enable or start services
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --network) [ "$#" -ge 2 ] || die "--network needs a value"; NETWORK=$2; shift 2 ;;
    --source-dir) [ "$#" -ge 2 ] || die "--source-dir needs a value"; SOURCE_DIR=$2; shift 2 ;;
    --domain) [ "$#" -ge 2 ] || die "--domain needs a value"; DOMAIN=$2; shift 2 ;;
    --relay-domain) [ "$#" -ge 2 ] || die "--relay-domain needs a value"; RELAY_DOMAIN=$2; shift 2 ;;
    --issuer-domain) [ "$#" -ge 2 ] || die "--issuer-domain needs a value"; ISSUER_DOMAIN=$2; shift 2 ;;
    --data-dir) [ "$#" -ge 2 ] || die "--data-dir needs a value"; DATA_DIR=$2; shift 2 ;;
    --etc-dir) [ "$#" -ge 2 ] || die "--etc-dir needs a value"; ETC_DIR=$2; shift 2 ;;
    --tls-cert) [ "$#" -ge 2 ] || die "--tls-cert needs a value"; TLS_CERT=$2; shift 2 ;;
    --tls-key) [ "$#" -ge 2 ] || die "--tls-key needs a value"; TLS_KEY=$2; shift 2 ;;
    --enable-relay) ENABLE_RELAY=1; shift ;;
    --enable-issuer) ENABLE_ISSUER=1; shift ;;
    --check) CHECK_ONLY=1; shift ;;
    --no-start) NO_START=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (use --help)" ;;
  esac
done

case "$NETWORK" in mainnet|testnet|regtest) ;; *) die "--network must be mainnet, testnet or regtest" ;; esac
[ -d "$SOURCE_DIR" ] || die "source directory does not exist: $SOURCE_DIR"
SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd)"
[ -d "$SOURCE_DIR/services/bridge" ] || die "source directory does not contain services/bridge: $SOURCE_DIR"
[ -f "$SOURCE_DIR/package-lock.json" ] || die "package-lock.json is missing from $SOURCE_DIR"
[ -z "$TLS_CERT" ] && [ -z "$TLS_KEY" ] || { [ -n "$TLS_CERT" ] && [ -n "$TLS_KEY" ] || die "--tls-cert and --tls-key must be supplied together"; }

NODE_BIN="$(command -v node || true)"
NPM_BIN="$(command -v npm || true)"
DASHD_BIN="$(command -v dashd || true)"
DASHCLI_BIN="$(command -v dash-cli || true)"
APACHECTL_BIN="$(command -v apachectl || command -v apache2ctl || true)"
SYSTEMCTL_BIN="$(command -v systemctl || true)"
[ -n "$NODE_BIN" ] || die "Node.js >= 22.18 is required"
[ -n "$NPM_BIN" ] || die "npm is required"
[ -n "$DASHD_BIN" ] || die "dashd is required on PATH (install Dash Core first)"
[ -n "$DASHCLI_BIN" ] || die "dash-cli is required on PATH (install Dash Core first)"
[ -n "$APACHECTL_BIN" ] || die "Apache (apachectl/apache2ctl) is required"
[ -n "$SYSTEMCTL_BIN" ] || die "systemd (systemctl) is required"
if [ -d /etc/apache2 ]; then
  APACHE_SITE_DIR=/etc/apache2/sites-available
  APACHE_SERVICE=apache2
else
  APACHE_SITE_DIR=/etc/httpd/conf.d
  APACHE_SERVICE=httpd
fi
node_major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
node_minor="$("$NODE_BIN" -p 'process.versions.node.split(".")[1]')"
if [ "$node_major" -lt 22 ] || { [ "$node_major" -eq 22 ] && [ "$node_minor" -lt 18 ]; }; then
  die "Node.js >= 22.18 is required (found $("$NODE_BIN" --version))"
fi
if [ "$CHECK_ONLY" -eq 1 ]; then
  say "prerequisites ok: node $("$NODE_BIN" --version), dashd, Apache, systemd"
  exit 0
fi
[ "$(id -u)" -eq 0 ] || die "installation needs root; use --check as an unprivileged prerequisite check"

read_env_value() {
  local file=$1 key=$2
  awk -F= -v key="$key" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$file"
}
check_existing_state_paths() {
  local configured
  if [ -f "$ENV_FILE" ]; then
    configured=$(read_env_value "$ENV_FILE" DASHD_DATA_DIR)
    [ -z "$configured" ] || [ "$configured" = "$DATA_DIR/dashd" ] || \
      die "$ENV_FILE keeps DASHD_DATA_DIR=$configured; rerun with --data-dir matching it or migrate the existing state first"
    configured=$(read_env_value "$ENV_FILE" DB_PATH)
    [ -z "$configured" ] || [ "$configured" = "$DATA_DIR/bridge/bridge.sqlite" ] || \
      die "$ENV_FILE keeps DB_PATH=$configured; rerun with --data-dir matching it or migrate the existing state first"
  fi
  if [ -f "$ETC_DIR/relay.env" ]; then
    configured=$(read_env_value "$ETC_DIR/relay.env" DB_PATH)
    [ -z "$configured" ] || [ "$configured" = "$DATA_DIR/relay/relay.sqlite" ] || \
      die "$ETC_DIR/relay.env keeps DB_PATH=$configured; rerun with --data-dir matching it or migrate the existing state first"
  fi
  if [ -f "$ETC_DIR/issuer.env" ]; then
    configured=$(read_env_value "$ETC_DIR/issuer.env" DB_PATH)
    [ -z "$configured" ] || [ "$configured" = "$DATA_DIR/issuer/issuer.sqlite" ] || \
      die "$ETC_DIR/issuer.env keeps DB_PATH=$configured; rerun with --data-dir matching it or migrate the existing state first"
  fi
}
check_existing_state_paths
install -d -m 0755 "$APACHE_SITE_DIR"

# Validate values used in generated config. Apache and dash.conf are line-oriented formats.
case "$DOMAIN" in *[!A-Za-z0-9._:-]*) die "--domain contains unsupported characters" ;; esac
[ -n "$RELAY_DOMAIN" ] || RELAY_DOMAIN="relay.$DOMAIN"
[ -n "$ISSUER_DOMAIN" ] || ISSUER_DOMAIN="issuer.$DOMAIN"
case "$RELAY_DOMAIN" in *[!A-Za-z0-9._:-]*) die "--relay-domain contains unsupported characters" ;; esac
case "$ISSUER_DOMAIN" in *[!A-Za-z0-9._:-]*) die "--issuer-domain contains unsupported characters" ;; esac
[[ "$HTTP_PORT" =~ ^[0-9]+$ && "$HTTPS_PORT" =~ ^[0-9]+$ ]] || die "Apache ports must be numeric"

install -d -m 0755 "$DATA_DIR" "$DATA_DIR/dashd" "$DATA_DIR/bridge" "$DATA_DIR/relay" "$DATA_DIR/issuer" "$ETC_DIR" "$ETC_DIR/secrets" "$ETC_DIR/issuer-keys" /usr/lib/govhub
[ -e /opt/govhub ] && [ ! -L /opt/govhub ] && die "/opt/govhub exists and is not a symlink"
ln -sfn "$SOURCE_DIR" /opt/govhub
if ! id govhub >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin govhub
fi
chown -R govhub:govhub "$DATA_DIR" "$ETC_DIR/issuer-keys"
chown root:govhub "$ETC_DIR"
chown govhub:govhub "$ETC_DIR/secrets"
chmod 0750 "$DATA_DIR" "$ETC_DIR"
chmod 0700 "$ETC_DIR/secrets" "$ETC_DIR/issuer-keys"

write_random() {
  local path=$1
  if [ ! -s "$path" ]; then
    (umask 077; openssl rand -hex 32 > "$path")
  fi
  chown govhub:govhub "$path"
  chmod 0600 "$path"
}
write_empty_secret() {
  local path=$1
  [ -e "$path" ] || : > "$path"
  chown govhub:govhub "$path"
  chmod 0600 "$path"
}
write_random "$ETC_DIR/secrets/core_rpc_password"
write_empty_secret "$ETC_DIR/secrets/bridge_identity.json"
write_random "$ETC_DIR/secrets/issuer_hmac_secret"
write_empty_secret "$ETC_DIR/secrets/issuer_report_key.json"

# Production dependencies are installed in the checkout so workspace packages remain resolvable
# without a registry tarball or a container image. npm rebuilds native better-sqlite3 as needed.
say "installing production Node dependencies"
(cd "$SOURCE_DIR" && "$NPM_BIN" ci --omit=dev --no-audit --no-fund)
if ! (cd "$SOURCE_DIR" && "$NODE_BIN" -e "require('better-sqlite3'); require('zeromq')"); then
  die "Node native dependencies did not build (better-sqlite3 and zeromq are required)"
fi
chown -R govhub:govhub "$SOURCE_DIR/node_modules"

if [ ! -e "$ENV_FILE" ]; then
  PLATFORM_NETWORK=$NETWORK
  [ "$NETWORK" = regtest ] && PLATFORM_NETWORK=testnet
  sed \
    -e 's|^GOVHUB_SOURCE_DIR=.*|GOVHUB_SOURCE_DIR=/opt/govhub|' \
    -e "s|^DASH_NETWORK=.*|DASH_NETWORK=$NETWORK|" \
    -e "s|^CORE_NETWORK=.*|CORE_NETWORK=$NETWORK|" \
    -e "s|^PLATFORM_NETWORK=.*|PLATFORM_NETWORK=$PLATFORM_NETWORK|" \
    -e "s|^DASHD_BIN=.*|DASHD_BIN=$DASHD_BIN|" \
    -e "s|^DASHD_DATA_DIR=.*|DASHD_DATA_DIR=$DATA_DIR/dashd|" \
    -e 's|^DASHD_CONFIG_TEMPLATE=.*|DASHD_CONFIG_TEMPLATE=/opt/govhub/deploy/dashd/dash.conf|' \
    -e "s|^RPC_PASSWORD_FILE=.*|RPC_PASSWORD_FILE=$ETC_DIR/secrets/core_rpc_password|" \
    -e "s|^CORE_RPC_PASSWORD_FILE=.*|CORE_RPC_PASSWORD_FILE=$ETC_DIR/secrets/core_rpc_password|" \
    -e "s|^BRIDGE_IDENTITY_KEY_FILE=.*|BRIDGE_IDENTITY_KEY_FILE=$ETC_DIR/secrets/bridge_identity.json|" \
    -e "s|^DB_PATH=.*|DB_PATH=$DATA_DIR/bridge/bridge.sqlite|" \
    "$DEPLOY_DIR/systemd/govhub.env.example" > "$ENV_FILE"
  chown root:govhub "$ENV_FILE"
  chmod 0640 "$ENV_FILE"
  say "created $ENV_FILE"
else
  # These two paths are managed by the installer and remain valid when the checkout moves.
  sed -i \
    -e 's|^GOVHUB_SOURCE_DIR=.*|GOVHUB_SOURCE_DIR=/opt/govhub|' \
    -e 's|^DASHD_CONFIG_TEMPLATE=.*|DASHD_CONFIG_TEMPLATE=/opt/govhub/deploy/dashd/dash.conf|' \
    "$ENV_FILE"
  if [ "$NETWORK" = regtest ] && [ "$(read_env_value "$ENV_FILE" PLATFORM_NETWORK)" = regtest ]; then
    sed -i 's|^PLATFORM_NETWORK=regtest$|PLATFORM_NETWORK=testnet|' "$ENV_FILE"
  fi
  say "kept existing settings in $ENV_FILE and refreshed installer-managed checkout paths"
fi

install -m 0755 "$DEPLOY_DIR/systemd/dashd-start.sh" /usr/lib/govhub/dashd-start.sh
chown root:root /usr/lib/govhub/dashd-start.sh

for unit in govhub.target govhub-dashd.service govhub-bridge.service govhub-relay.service govhub-issuer.service; do
  sed -e "s|@ETC_DIR@|$(escape_sed "$ETC_DIR")|g" \
      -e "s|@DATA_DIR@|$(escape_sed "$DATA_DIR")|g" \
      "$DEPLOY_DIR/systemd/$unit" > "/etc/systemd/system/$unit"
done
# Unit templates use /usr/bin/node for portability. Replace it with the detected path when Node
# is installed under /usr/local or an asdf-managed prefix.
sed -i "s|ExecStart=/usr/bin/node|ExecStart=$NODE_BIN|g" /etc/systemd/system/govhub-bridge.service /etc/systemd/system/govhub-relay.service /etc/systemd/system/govhub-issuer.service

if [ "$ENABLE_RELAY" -eq 1 ] && [ ! -e "$ETC_DIR/relay.env" ]; then
  sed "s|^DB_PATH=.*|DB_PATH=$DATA_DIR/relay/relay.sqlite|" "$DEPLOY_DIR/systemd/relay.env.example" > "$ETC_DIR/relay.env"
  chown root:govhub "$ETC_DIR/relay.env"; chmod 0640 "$ETC_DIR/relay.env"
fi
if [ "$ENABLE_ISSUER" -eq 1 ] && [ ! -e "$ETC_DIR/issuer.env" ]; then
  sed -e "s|^DB_PATH=.*|DB_PATH=$DATA_DIR/issuer/issuer.sqlite|" \
      -e "s|^NETWORK=.*|NETWORK=$NETWORK|" \
      -e "s|^ISSUER_HMAC_SECRET_FILE=.*|ISSUER_HMAC_SECRET_FILE=$ETC_DIR/secrets/issuer_hmac_secret|" \
      -e "s|^ISSUER_REPORT_KEY_FILE=.*|ISSUER_REPORT_KEY_FILE=$ETC_DIR/secrets/issuer_report_key.json|" \
      -e "s|^ISSUER_KEY_DIR=.*|ISSUER_KEY_DIR=$ETC_DIR/issuer-keys|" \
      "$DEPLOY_DIR/systemd/issuer.env.example" > "$ETC_DIR/issuer.env"
  chown root:govhub "$ETC_DIR/issuer.env"; chmod 0640 "$ETC_DIR/issuer.env"
fi

if command -v a2enmod >/dev/null 2>&1; then
  a2enmod proxy proxy_http headers rewrite >/dev/null
  [ -z "$TLS_CERT" ] || a2enmod ssl >/dev/null
fi

enable_apache_site() {
  if command -v a2ensite >/dev/null 2>&1; then a2ensite "$1" >/dev/null; fi
}
disable_apache_site() {
  if command -v a2dissite >/dev/null 2>&1; then a2dissite "$1" >/dev/null 2>&1 || true; fi
}

HTTP_REDIRECT=
if [ -n "$TLS_CERT" ]; then
  [ -r "$TLS_CERT" ] && [ -r "$TLS_KEY" ] || die "TLS certificate and key must be readable"
  HTTP_REDIRECT="    Redirect permanent / https://$DOMAIN/"
fi
# The public Apache config uses only the bridge. Relay and issuer get separate hostnames or paths
# when operators add their own vhosts; their service ports remain loopback-only by default.
CORS_ALLOW_ORIGIN='*'
sed -e "s|@DOMAIN@|$(escape_sed "$DOMAIN")|g" \
    -e "s|@HTTP_PORT@|$HTTP_PORT|g" \
    -e "s|@BRIDGE_PORT@|8787|g" \
    -e "s|@CORS_ALLOW_ORIGIN@|$CORS_ALLOW_ORIGIN|g" \
    -e "s|@HTTP_REDIRECT@|$(escape_sed "$HTTP_REDIRECT")|g" \
    -e 's|@HTTPS_VHOST@||g' \
    "$DEPLOY_DIR/apache/govhub.conf.template" > "$APACHE_SITE_DIR/govhub.conf"
if [ -n "$TLS_CERT" ]; then
  sed -i -e '/^[[:space:]]*ProxyPass[[:space:]]/d' -e '/^[[:space:]]*ProxyPassReverse[[:space:]]/d' "$APACHE_SITE_DIR/govhub.conf"
  cat >> "$APACHE_SITE_DIR/govhub.conf" <<EOF

<IfModule mod_ssl.c>
<VirtualHost *:$HTTPS_PORT>
    ServerName $DOMAIN
    SSLEngine on
    SSLCertificateFile $TLS_CERT
    SSLCertificateKeyFile $TLS_KEY
    RequestHeader set X-Forwarded-For "%{REMOTE_ADDR}s"
    Header onsuccess unset Access-Control-Allow-Origin
    Header onsuccess unset Access-Control-Allow-Methods
    Header onsuccess unset Access-Control-Allow-Headers
    Header always unset Access-Control-Allow-Origin
    Header always unset Access-Control-Allow-Methods
    Header always unset Access-Control-Allow-Headers
    Header always set Access-Control-Allow-Origin "*"
    Header always set Access-Control-Allow-Methods "GET, HEAD, POST, OPTIONS"
    Header always set Access-Control-Allow-Headers "Content-Type, Authorization"
    RewriteEngine On
    RewriteCond %{REQUEST_METHOD} !^(GET|HEAD|POST|OPTIONS)$
    RewriteRule ^ - [R=405,L]
    RewriteCond %{REQUEST_METHOD} ^POST$
    RewriteCond %{REQUEST_URI} !^/v1/quorum-proof$
    RewriteRule ^ - [R=405,L]
    LimitRequestBody 1048576
    ProxyPass / http://127.0.0.1:8787/ retry=0 timeout=60
    ProxyPassReverse / http://127.0.0.1:8787/
    CustomLog /dev/null combined
    ErrorLogFormat "[%t] [%l] [pid %P] %F: %E: %M"
    ErrorLog syslog:local1
</VirtualHost>
</IfModule>
EOF
fi

write_aux_vhost() {
  local name=$1 domain=$2 port=$3 enabled=$4
  local file="$APACHE_SITE_DIR/govhub-$name.conf"
  if [ "$enabled" -eq 0 ]; then
    disable_apache_site "govhub-$name"
    return
  fi
  cat > "$file" <<EOF
<VirtualHost *:$HTTP_PORT>
    ServerName $domain
    $(if [ -n "$TLS_CERT" ]; then printf 'Redirect permanent / https://%s/\n' "$domain"; fi)
    RequestHeader set X-Forwarded-For "%{REMOTE_ADDR}s"
    Header onsuccess unset Access-Control-Allow-Origin
    Header onsuccess unset Access-Control-Allow-Methods
    Header onsuccess unset Access-Control-Allow-Headers
    Header always unset Access-Control-Allow-Origin
    Header always unset Access-Control-Allow-Methods
    Header always unset Access-Control-Allow-Headers
    Header always set Access-Control-Allow-Origin "*"
    Header always set Access-Control-Allow-Methods "GET, POST, OPTIONS"
    Header always set Access-Control-Allow-Headers "Content-Type, Authorization"
    ProxyPass / http://127.0.0.1:$port/ retry=0 timeout=60
    ProxyPassReverse / http://127.0.0.1:$port/
    LimitRequestBody 1048576
    CustomLog /dev/null combined
    ErrorLogFormat "[%t] [%l] [pid %P] %F: %E: %M"
    ErrorLog syslog:local1
</VirtualHost>
EOF
  if [ -n "$TLS_CERT" ]; then
    sed -i -e '/^[[:space:]]*ProxyPass[[:space:]]/d' -e '/^[[:space:]]*ProxyPassReverse[[:space:]]/d' "$file"
  fi
  if [ -n "$TLS_CERT" ]; then
    cat >> "$file" <<EOF
<IfModule mod_ssl.c>
<VirtualHost *:$HTTPS_PORT>
    ServerName $domain
    SSLEngine on
    SSLCertificateFile $TLS_CERT
    SSLCertificateKeyFile $TLS_KEY
    RequestHeader set X-Forwarded-For "%{REMOTE_ADDR}s"
    Header onsuccess unset Access-Control-Allow-Origin
    Header onsuccess unset Access-Control-Allow-Methods
    Header onsuccess unset Access-Control-Allow-Headers
    Header always unset Access-Control-Allow-Origin
    Header always unset Access-Control-Allow-Methods
    Header always unset Access-Control-Allow-Headers
    Header always set Access-Control-Allow-Origin "*"
    Header always set Access-Control-Allow-Methods "GET, POST, OPTIONS"
    Header always set Access-Control-Allow-Headers "Content-Type, Authorization"
    ProxyPass / http://127.0.0.1:$port/ retry=0 timeout=60
    ProxyPassReverse / http://127.0.0.1:$port/
    LimitRequestBody 1048576
    CustomLog /dev/null combined
    ErrorLogFormat "[%t] [%l] [pid %P] %F: %E: %M"
    ErrorLog syslog:local1
</VirtualHost>
</IfModule>
EOF
  fi
  enable_apache_site "govhub-$name"
}
write_aux_vhost relay "$RELAY_DOMAIN" 8788 "$ENABLE_RELAY"
write_aux_vhost issuer "$ISSUER_DOMAIN" 8789 "$ENABLE_ISSUER"
disable_apache_site 000-default
enable_apache_site govhub
"$APACHECTL_BIN" configtest

"$SYSTEMCTL_BIN" daemon-reload
if [ "$NO_START" -eq 0 ]; then
  "$SYSTEMCTL_BIN" enable --now govhub.target
  [ "$ENABLE_RELAY" -eq 0 ] || "$SYSTEMCTL_BIN" enable --now govhub-relay.service
  [ "$ENABLE_ISSUER" -eq 0 ] || "$SYSTEMCTL_BIN" enable --now govhub-issuer.service
  "$SYSTEMCTL_BIN" reload "$APACHE_SERVICE" 2>/dev/null || "$SYSTEMCTL_BIN" restart "$APACHE_SERVICE"
else
  say "files installed; services were not enabled or started (--no-start)"
fi

cat <<EOF

Native govhub installation is ready.
  status: systemctl status govhub.target govhub-dashd govhub-bridge
  logs:   journalctl -u govhub-dashd -u govhub-bridge -f
  API:    curl http://127.0.0.1:$HTTP_PORT/v1/status
  config: $ENV_FILE

Apache TLS is disabled unless --tls-cert and --tls-key were supplied. Use HTTPS for a public
deployment because the web app needs a secure context for WebAuthn and crypto.subtle.
EOF
