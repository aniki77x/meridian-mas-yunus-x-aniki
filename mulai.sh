#!/bin/bash
cd "$(dirname "$0")"
pm2 delete tunnel 2>/dev/null
rm -f /tmp/tunnel.log
pm2 start cloudflared --name tunnel --interpreter none -o /tmp/tunnel.log -e /tmp/tunnel.log -- tunnel --no-autoupdate --url http://127.0.0.1:8787 >/dev/null
for i in $(seq 1 30); do
  URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' /tmp/tunnel.log | grep -v '^https://api\.' | head -1)
  [ -n "$URL" ] && break
  sleep 1
done
[ -z "$URL" ] && { echo "Link belum ketemu, coba lagi"; exit 1; }
sed -i "s|^MINIAPP_URL=.*|MINIAPP_URL=$URL|" .env
pm2 delete agentlp 2>/dev/null
pm2 start ecosystem.config.cjs
echo ""
echo "Link Mini App: $URL"
