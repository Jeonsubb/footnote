#!/bin/sh
# Deploys version 2 (design 004) beside the running v1 demo: its own directory (~/footnote-v2),
# its own services (footnote-v2-*), its own .env (copied from V2_ENV once) and state. v1 is not restarted.
# Usage: HOST=ubuntu@1.2.3.4 KEY=path/to/key V2_ENV=path/to/v2/.env sh ops/deploy-v2.sh
set -e
cd "$(dirname "$0")/.."
: "${HOST:?set HOST=user@host}"
SSH="ssh ${KEY:+-i $KEY} ${KNOWN_HOSTS:+-o UserKnownHostsFile=$KNOWN_HOSTS} -o BatchMode=yes"
rsync -az --delete -e "$SSH" \
  --exclude node_modules --exclude .git --exclude var --exclude .secrets --exclude .env \
  --exclude contracts/out --exclude contracts/cache --exclude contracts/lib --exclude '*.raw.txt' --exclude deployments \
  ./ "$HOST:footnote-v2/"
if [ -n "$V2_ENV" ]; then rsync -az -e "$SSH" "$V2_ENV" "$HOST:footnote-v2/.env"; $SSH "$HOST" "chmod 600 ~/footnote-v2/.env"; fi
if [ -n "$V2_DEPLOYMENTS" ]; then rsync -az -e "$SSH" "$V2_DEPLOYMENTS/" "$HOST:footnote-v2/deployments/"; fi
$SSH "$HOST" 'set -e
cd ~/footnote-v2
npm ci --no-audit --no-fund --silent
sudo cp ops/v2/footnote-v2-*.service /etc/systemd/system/
sudo cp ops/nginx.conf /etc/nginx/sites-available/footnote
sudo systemctl daemon-reload
sudo systemctl enable footnote-v2-sim footnote-v2-publishers footnote-v2-payer >/dev/null 2>&1
sudo systemctl restart footnote-v2-sim footnote-v2-publishers footnote-v2-payer
sudo nginx -t -q && sudo systemctl reload nginx
sleep 5
systemctl is-active footnote-v2-sim footnote-v2-publishers footnote-v2-payer footnote-payer nginx | tr "\n" " "; echo'
