# casemap collector

A small server that collects **crash reports and feedback about casemap itself** from the machines
where you run casemap. One Node file, no dependencies, reports stored as JSONL.

It does not collect cases, prompts, model replies or run results: casemap never sends those.

## What a report holds

| Field | Example |
|---|---|
| `kind` | `crash` or `feedback` |
| `casemap`, `command` | `0.0.1`, `run` |
| `node`, `platform`, `arch` | `24.14.1`, `win32`, `x64` |
| `fingerprint` | hash of the error type and its top stack frames, to group the same bug |
| `error` | name, message and stack, with the working folder, home folder and casemap's install folder replaced (`<cwd>`, `~`, `<casemap>`), and anything that looks like a key or an email removed |
| `message` | for feedback: the text the user typed (scrubbed the same way) |

The server keeps only these fields, whatever a client sends, adds an id and the time, and stores
no IP address.

## Run it

```bash
npm run casemap:collector          # builds dist/collector.cjs (from the repository root)
COLLECTOR_ADMIN_TOKEN=$(openssl rand -hex 24) \
COLLECTOR_INGEST_TOKEN=$(openssl rand -hex 12) \
node packages/casemap-collector/dist/collector.cjs
```

| Variable | Default | |
|---|---|---|
| `COLLECTOR_ADMIN_TOKEN` | (required, 16+ characters) | to read reports |
| `COLLECTOR_INGEST_TOKEN` | none | clients send it; without it anyone who knows the URL can post |
| `PORT` | `8787` | |
| `HOST` | `127.0.0.1` | set `0.0.0.0` to listen on the network (the Docker image does) |
| `DATA_DIR` | `./data` | one `reports-YYYY-MM-DD.jsonl` per day; back this folder up |

Limits: 32 KB per report, 30 reports per client IP per minute, 5000 reports per day.

### On a small VPS with Docker

```bash
npm run casemap:collector
cd packages/casemap-collector
docker build -t casemap-collector .
docker run -d --name casemap-collector --restart unless-stopped \
  -e COLLECTOR_ADMIN_TOKEN=... -e COLLECTOR_INGEST_TOKEN=... \
  -v casemap-data:/data -p 127.0.0.1:8787:8787 casemap-collector
```

Put HTTPS in front of it (casemap only sends reports over HTTPS, except to `localhost`).
With [Caddy](https://caddyserver.com), the whole config is:

```
errors.your-domain.com {
  reverse_proxy 127.0.0.1:8787
}
```

## Turn reports on in casemap

On each machine (reports are off until you do this):

```bash
export CASEMAP_REPORT_URL=https://errors.your-domain.com
export CASEMAP_REPORT_TOKEN=<the ingest token>
```

- When casemap hits a bug, it prints the error and `Sent crash report r_... to errors.your-domain.com`.
  Mistakes in your files or arguments (a missing run, a bad config) are not reported.
- `casemap feedback "diff should accept labels"` sends a note.
- `--no-report` skips the report for one command; `CASEMAP_REPORT=off` turns reports off.

## Read the reports

```bash
curl -H "Authorization: Bearer $COLLECTOR_ADMIN_TOKEN" https://errors.your-domain.com/v1/groups
curl -H "Authorization: Bearer $COLLECTOR_ADMIN_TOKEN" "https://errors.your-domain.com/v1/reports?kind=feedback&limit=20"
```

`/v1/groups` puts the same bug together: count, first and last seen, casemap versions and platforms,
and the latest report. Filters for `/v1/reports`: `kind`, `fingerprint`, `limit` (up to 500).
