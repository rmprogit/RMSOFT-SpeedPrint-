# SPEED PRINT – HTTPS & Production Deployment Setup

## Option A: Nginx Reverse Proxy (Recommended)
1. Configure DNS/hosts for your kiosk domain (e.g., `print.speedprint.local` or public domain for Razorpay webhooks).
2. Obtain TLS certificate (Let's Encrypt Certbot or shop internal CA installed on kiosk tablets/PCs).
3. Use `deployment/nginx.conf` (includes WebSocket proxy headers for `/ws/print-agent` and `client_max_body_size 55M`).
4. Set `TRUST_PROXY=true` and `HTTPS_ENABLED=true` (for secure cookies when served behind HTTPS proxy, keep native Node `HTTPS_ENABLED=false` if Nginx terminates TLS, or set `COOKIE_SECURE` via Nginx `X-Forwarded-Proto`).

## Option B: Native Node.js HTTPS
1. Generate or install key & cert files (`server.key`, `server.crt`).
2. Set in `.env`:
   ```env
   HTTPS_ENABLED=true
   TLS_KEY_PATH=C:/certs/server.key
   TLS_CERT_PATH=C:/certs/server.crt
   ```
3. Point Print Agent `AGENT_BACKEND_URL=https://...` and `AGENT_WS_URL=wss://...`.

