# medmed-alerts Worker

The missed-dose checker on Cloudflare. It runs every five minutes and does what `scripts/check_missed.py` does on GitHub, without using Actions minutes.

- `checker.js` decides what to alert about and words it. If you change it or `check_missed.py`, change both, then run `python3 scripts/test_worker_parity.py`.
- `push.js` sends to Apple's push service and to web push.
- `index.js` ties them together and keeps its Firebase sign-in in a Durable Object.
- `MODE` in `wrangler.toml`: `watch` compares with GitHub's checker and sends nothing, `live` sends.
- `GET /health` says whether the last check worked. The other addresses need a key that only the deploy job has.
- `.github/workflows/alerts-worker.yml` deploys it and copies the keys from this repo's secrets. It needs `CLOUDFLARE_API_TOKEN`.

The two checkers can run together. Each skips an alert the other has marked as sent, and this one marks it only after a phone took it.
