#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then echo "run as root" >&2; exit 1; fi
if [[ -z ${DOMAIN:-} || ! ${DOMAIN} =~ ^[A-Za-z0-9.-]+$ ]]; then echo "set DOMAIN to the public Cloud hostname" >&2; exit 1; fi
command -v rsync >/dev/null || { echo "rsync is required" >&2; exit 1; }
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }
command -v node >/dev/null || { echo "Node.js 22.18 or newer is required" >&2; exit 1; }
node_major=$(node -p 'process.versions.node.split(".")[0]')
if (( node_major < 22 )); then echo "Node.js 22.18 or newer is required" >&2; exit 1; fi

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
install -d -m 0755 /opt/echo-hand
rsync -a --delete --exclude .git --exclude node_modules --exclude target "${repo_root}/" /opt/echo-hand/
if ! id loop-evolution >/dev/null 2>&1; then useradd --system --home-dir /var/lib/loop-evolution --create-home --shell /usr/sbin/nologin loop-evolution; fi
install -d -o loop-evolution -g loop-evolution -m 0700 /var/lib/loop-evolution/state /var/lib/loop-evolution/tls
install -d -m 0755 /etc/caddy
if [[ ! -e /var/lib/loop-evolution/config.json ]]; then install -o loop-evolution -g loop-evolution -m 0600 /opt/echo-hand/deploy/cloud/config.example.json /var/lib/loop-evolution/config.json; fi
if [[ ! -x /opt/echo-hand/node_modules/.bin/pnpm ]]; then
  corepack enable
  cd /opt/echo-hand
  corepack pnpm install --frozen-lockfile
fi
if [[ ! -e /var/lib/loop-evolution/tls/gateway.key ]]; then
  openssl req -x509 -newkey ed25519 -nodes -days 3650 -keyout /var/lib/loop-evolution/tls/gateway.key -out /var/lib/loop-evolution/tls/gateway.crt -subj "/CN=loop-evolution-gateway" >/dev/null 2>&1
  chown loop-evolution:loop-evolution /var/lib/loop-evolution/tls/gateway.*
  chmod 0600 /var/lib/loop-evolution/tls/gateway.key
fi
service_token=$(node -e 'const fs=require("node:fs"); const c=JSON.parse(fs.readFileSync("/var/lib/loop-evolution/config.json","utf8")); process.stdout.write(typeof c.clientServiceToken === "string" ? c.clientServiceToken : "")')
if [[ ${service_token} =~ ^[A-Za-z0-9_-]{32,128}$ ]]; then
  node -e 'const fs=require("node:fs"); const p="/var/lib/loop-evolution"; const c=JSON.parse(fs.readFileSync(p+"/config.json","utf8")); const g={upstream:"http://127.0.0.1:18788",clientServiceToken:c.clientServiceToken,cert:fs.readFileSync(p+"/tls/gateway.crt","utf8"),key:fs.readFileSync(p+"/tls/gateway.key","utf8")}; fs.writeFileSync(p+"/gateway.json",JSON.stringify(g),{mode:0o600});'
  chown loop-evolution:loop-evolution /var/lib/loop-evolution/gateway.json
  chmod 0600 /var/lib/loop-evolution/gateway.json
else
  echo "config.json still has a placeholder clientServiceToken; edit it and rerun this installer before starting the gateway" >&2
fi
sed "s/\$DOMAIN/${DOMAIN}/g" /opt/echo-hand/deploy/cloud/Caddyfile > /etc/caddy/Caddyfile
install -m 0644 /opt/echo-hand/deploy/cloud/loop-evolution.service /etc/systemd/system/loop-evolution.service
install -m 0644 /opt/echo-hand/deploy/cloud/loop-evolution-gateway.service /etc/systemd/system/loop-evolution-gateway.service
systemctl daemon-reload
echo "installed. Edit /var/lib/loop-evolution/config.json and rerun this installer before starting services."
