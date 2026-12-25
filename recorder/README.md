# Bus recorder for the Raspberry Pi

Notes where the buses on your routes are every 30 seconds. Each night it replays them through the app's own maths
to learn how wrong its arrival times usually are, and can send that small table to the Worker.

**Set up** (Docker, 64-bit; in this folder)
```sh
cp config.example.toml config.toml    # your routes, area and contact address
cp .env.example .env && chmod 600 .env   # your BODS key
mkdir data                            # or set DATA_DIR in .env to a folder on another drive
docker compose up -d --build
docker compose logs -f
```
Git ignores all of those files. If your user isn't number 1000 (`id -u`), add `RUN_AS=1001:1001` to `.env`.

**Look at it:** `docker compose exec recorder python recorder.py status`
"Not seen" means it was listening and no bus came. "Can't say" means it wasn't listening.

**Send the table:** make a key with `openssl rand -hex 32`. Save it as the secret `SPREAD_KEY` on the Worker and in
`.env`, set `upload_url` in `config.toml`, then `docker compose up -d --build`. `/health` shows when it arrived.

**Good to know**
- Learning starts the second night. A figure needs 60 buses, so quiet routes take weeks.
- It writes every 10 minutes, in one go. A power cut loses up to 10 minutes. If the disk fills or fails, it keeps two
  days in memory and says so in the log.
- Raw positions are kept 90 days: roughly 200 MB for three busy routes.
- Update after `git pull` with `docker compose up -d --build`; if the maths changed, old days are scored again.
- Database damaged? Stop it, move `recorder.db*` away and start again.
- Route shapes come from [Transitous](https://transitous.org), run by volunteers: at most 120 slow requests a night.
