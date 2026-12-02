#!/bin/sh
# Copies the working tree to a server and restarts the services.
# Usage: HOST=ubuntu@1.2.3.4 KEY=path/to/key sh ops/deploy.sh
set -e
cd "$(dirname "$0")/.."
: "${HOST:?set HOST=user@host}"
SSH="ssh ${KEY:+-i $KEY} ${KNOWN_HOSTS:+-o UserKnownHostsFile=$KNOWN_HOSTS} -o BatchMode=yes"
rsync -az --delete -e "$SSH" \
  --exclude node_modules --exclude .git --exclude var --exclude .secrets --exclude .env \
  --exclude contracts/out --exclude contracts/cache --exclude contracts/lib --exclude '*.raw.txt' \
  ./ "$HOST:footnote/"
$SSH "$HOST" 'set -e
cd ~/footnote
npm ci --no-audit --no-fund --silent
sudo cp ops/systemd/footnote-*.service /etc/systemd/system/
sudo cp ops/nginx.conf /etc/nginx/sites-available/footnote
sudo ln -sf /etc/nginx/sites-available/footnote /etc/nginx/sites-enabled/footnote
sudo rm -f /etc/nginx/sites-enabled/default
sudo systemctl daemon-reload
MODE=$(grep -E "^HSP_MODE=" .env | cut -d= -f2)
if [ "$MODE" = "real" ]; then sudo systemctl disable --now footnote-sim 2>/dev/null || true; else sudo systemctl enable --now footnote-sim; sudo systemctl restart footnote-sim; fi
sudo systemctl enable footnote-publishers footnote-payer >/dev/null 2>&1
sudo systemctl restart footnote-publishers footnote-payer
sudo nginx -t -q && sudo systemctl reload nginx
sleep 4
systemctl is-active footnote-sim footnote-publishers footnote-payer nginx | tr "\n" " "; echo'
