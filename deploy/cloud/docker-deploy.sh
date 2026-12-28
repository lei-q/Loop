#!/usr/bin/env bash
set -euo pipefail
root=${1:-/opt/echo-hand}
cd "$root"
install -d -m 0700 /data/loop-evolution/private /data/loop-evolution/state
if [[ ! -s /data/loop-evolution/private/config.json ]]; then echo 'missing /data/loop-evolution/private/config.json' >&2; exit 1; fi
if [[ ! -s /data/loop-evolution/private/gateway.crt || ! -s /data/loop-evolution/private/gateway.key ]]; then
  openssl req -x509 -newkey ed25519 -nodes -days 3650 -keyout /data/loop-evolution/private/gateway.key -out /data/loop-evolution/private/gateway.crt -subj '/CN=loop-cloud-gateway' >/dev/null 2>&1
  chmod 0600 /data/loop-evolution/private/gateway.key
fi
python3 - <<'PYCFG'
import json, pathlib, secrets, string
d = pathlib.Path('/data/loop-evolution/private')
token_file = d / 'gateway-token'
if token_file.exists():
    token = token_file.read_text().strip()
else:
    alphabet = string.ascii_letters + string.digits + '_-'
    token = ''.join(secrets.choice(alphabet) for _ in range(48))
    token_file.write_text(token + '\n')
    token_file.chmod(0o600)
g = {'upstream': 'http://127.0.0.1:18789', 'clientServiceToken': token, 'cert': (d / 'gateway.crt').read_text(), 'key': (d / 'gateway.key').read_text()}
(d / 'gateway.json').write_text(json.dumps(g))
PYCFG
chmod 0600 /data/loop-evolution/private/gateway.json
docker compose -f docker-compose.yml build --pull evolution
docker compose -f docker-compose.yml up -d
docker compose -f docker-compose.yml ps
