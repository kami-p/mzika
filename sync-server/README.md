# Mzika sync server

Relay for Mzika's **synced listening** (one host, up to 8 listeners per room).
Runs free on Cloudflare Workers. It only passes messages along; nothing is stored.

## Deploy (once)

1. Make a free account at https://dash.cloudflare.com/sign-up
2. In this folder:

   ```bash
   npm install
   npx wrangler login
   npx wrangler deploy
   ```

3. Wrangler prints your address, like `https://mzika-sync.<you>.workers.dev`.
   In Mzika open **SYNC → SERVER** and paste it there (or put it in `DEFAULT_SERVER` in `src/js/sync.js` before building).

## Run locally

```bash
npm install
npx wrangler dev      # ws://localhost:8787
```
