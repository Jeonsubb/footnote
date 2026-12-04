#!/bin/sh
# Deploys version 3 (design 005) beside the running v1 demo: its own directory (~/footnote-v3),
# one service (footnote-v3), its own .env (copied from V3_ENV once) and state. v1 is not restarted.
# Usage: HOST=ubuntu@1.2.3.4 KEY=path/to/key V3_ENV=path/to/v3/.env V3_DEPLOYMENTS=path/to/v3/deployments sh ops/deploy-v3.sh
set -e
cd "$(dirname "$0")/.."
: "${HOST:?set HOST=user@host}"
SSH="ssh ${KEY:+-i $KEY} ${KNOWN_HOSTS:+-o UserKnownHostsFile=$KNOWN_HOSTS} -o BatchMode=yes"
rsync -az --delete -e "$SSH" \
  --exclude node_modules --exclude .git --exclude var --exclude .secrets --exclude .env \
  --exclude contracts/out --exclude contracts/cache --exclude contracts/lib --exclude '*.raw.txt' --exclude deployments \
  ./ "$HOST:footnote-v3/"
if [ -n "$V3_ENV" ]; then rsync -az -e "$SSH" "$V3_ENV" "$HOST:footnote-v3/.env"; $SSH "$HOST" "chmod 600 ~/footnote-v3/.env"; fi
if [ -n "$V3_DEPLOYMENTS" ]; then rsync -az -e "$SSH" "$V3_DEPLOYMENTS/" "$HOST:footnote-v3/deployments/"; fi
$SSH "$HOST" 'set -e
cd ~/footnote-v3
npm ci --no-audit --no-fund --silent
sudo cp ops/v3/footnote-v3.service /etc/systemd/system/
sudo cp ops/nginx.conf /etc/nginx/sites-available/footnote
sudo systemctl daemon-reload
sudo systemctl enable footnote-v3 >/dev/null 2>&1
sudo systemctl restart footnote-v3
sudo nginx -t -q && sudo systemctl reload nginx
sleep 5
systemctl is-active footnote-v3 footnote-v2-payer footnote-payer nginx | tr "\n" " "; echo'
