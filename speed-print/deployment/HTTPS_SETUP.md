# SPEED PRINT – HTTPS & Production Deployment Setup

## Option A: Nginx Reverse Proxy (Recommended)
1. Configure DNS/hosts for your kiosk domain (e.g., `print.speedprint.local` or public domain for Razorpay webhooks).
2. Obtain TLS certificate (Let's Encrypt Certbot or shop internal CA installed on kiosk tablets/PCs).
3. Use `deployment/nginx.conf` (includes hardened Mozilla Intermediate TLS 1.2/1.3 ciphers, security headers, WebSocket proxy headers for `/ws/print-agent`, `client_max_body_size 2M` default with `55M` scoped to upload endpoints).
4. Set in `.env` when Nginx terminates TLS:
   ```env
   HTTPS_ENABLED=false
   TRUST_PROXY=true
   ```
   With `TRUST_PROXY=true`, Express honors Nginx's `X-Forwarded-Proto: https` header automatically for secure session cookies and HTTPS redirect/origin checks, while Node listens on plain HTTP (`127.0.0.1:4000`) behind Nginx.

## Option B: Native Node.js HTTPS
1. Generate or install key & cert files (`server.key`, `server.crt`).
2. Set in `.env`:
   ```env
   HTTPS_ENABLED=true
   TRUST_PROXY=false
   TLS_KEY_PATH=C:/certs/server.key
   TLS_CERT_PATH=C:/certs/server.crt
   ```
3. Point Print Agent `AGENT_BACKEND_URL=https://...` and `AGENT_WS_URL=wss://...`.

