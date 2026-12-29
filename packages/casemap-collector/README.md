# casemap collector

A small server that collects **crash reports and feedback about casemap itself** from the machines
where you run casemap. It runs free on Cloudflare Workers with a D1 database, or as one Node file
on any machine. No dependencies.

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

The server keeps only these fields, whatever a client sends, and adds an id, the time and a `source`.
It stores no IP address. `source` is a keyed hash (HMAC, with a key derived from the admin token) of
the sender's network (/24 for IPv4, /48 for IPv6). It tells "50 reports from one network" apart from
"50 reports from 30 networks", and cannot be turned back into an address without the admin token.

## Host it free: Cloudflare Workers + D1

The free plan covers far more than a collector needs: about 100,000 requests a day, and a 500 MB
database with 100,000 rows written a day. There is no server to update, and HTTPS comes with it. Free plans can
change; nothing here depends on Cloudflare beyond the `worker.ts` adapter, so the same reports can move
to the Node version below.

You need a Cloudflare account. From `packages/casemap-collector`:

```bash
npx wrangler login
npx wrangler d1 create casemap-collector          # prints a database_id
cp wrangler.toml.example wrangler.toml            # put the database_id in it (wrangler.toml is git-ignored)
npx wrangler d1 execute casemap-collector --remote --file schema.sql
npx wrangler secret put ADMIN_TOKEN               # paste: openssl rand -hex 24
npx wrangler secret put INGEST_TOKEN              # optional; clients then have to send it
npm run casemap:collector --prefix ../..          # builds dist/worker.js
npx wrangler deploy                               # prints https://casemap-collector.<you>.workers.dev
```

Secrets go in with `wrangler secret put`, which asks for them; they are never in a file or the
repository. Without `ADMIN_TOKEN` (16 characters or more) the worker answers 503 to everything.

### On your own subdomain

To serve it at, say, `reports.example.com` instead of `workers.dev`, uncomment the `routes` line in
`wrangler.toml` and deploy again; Cloudflare adds the DNS record and the certificate. This only works
when the domain's DNS is on Cloudflare, in the same account. If it is somewhere else (Route 53, your
registrar...), either move the domain's DNS to Cloudflare (every record of the domain moves with it:
copy them all first, or the site and mail stop working), or keep the DNS where it is and run the Node
version below on a server you already have, with an `A` record for the subdomain pointing at it.
A `CNAME` to `*.workers.dev` does not work.

To read the data straight from the database:
`npx wrangler d1 execute casemap-collector --remote --command "SELECT day, COUNT(*) FROM reports GROUP BY day"`.

## Or run it on your own machine (Node 20 or newer)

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
| `TRUST_PROXY` | off | `1` behind a reverse proxy on the same machine, so each sender's network is known (it reads the last `X-Forwarded-For` entry, the one your proxy adds) |

Limits, on both hosts: 32 KB per report, 10 attempts per network per minute, 200 reports per
network per day, 5000 reports per day in all.

### On a small VPS with Docker

```bash
npm run casemap:collector
cd packages/casemap-collector
docker build -t casemap-collector .
docker run -d --name casemap-collector --restart unless-stopped \
  -e COLLECTOR_ADMIN_TOKEN=... -e COLLECTOR_INGEST_TOKEN=... -e TRUST_PROXY=1 \
  -v casemap-data:/data -p 127.0.0.1:8787:8787 casemap-collector
```

Put HTTPS in front of it (casemap only sends reports over HTTPS, except to `localhost`).
Point a subdomain at the server first (an `A` record to its address). With
[Caddy](https://caddyserver.com), which gets the certificate itself, the whole config is:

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

`/v1/groups` puts the same bug together: count, number of sender networks (`sources`), first and last
seen, casemap versions and platforms, and the latest report. Filters for `/v1/reports`: `kind`, `fingerprint`, `limit` (up to 500).

## Record what was done about a group

```bash
curl -X POST -H "Authorization: Bearer $COLLECTOR_ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"fingerprint": "abcdef0123456789", "status": "ignored", "version": "0.0.1", "note": "not a bug"}' \
  https://errors.your-domain.com/v1/status
```

`status` is `pr-open`, `needs-human`, `not-reproducible` or `ignored`, with the casemap `version` current
at the time, and optionally `url` (https) and `note`. It shows on the group in `/v1/groups` and is kept
(in `status.json` in the data folder, or in the D1 database). A group handled at version X comes back when a version newer than X
still crashes the same way; an `ignored` group never comes back.

## Automatic fix proposals (GitHub Actions)

[`.github/workflows/crash-fix.yml`](../../.github/workflows/crash-fix.yml) turns crash reports into pull
requests that a person reviews. It never merges anything. Once a day (or when you start it by hand) it:

1. asks the collector for the crash group that needs work and that the most networks reported, among
   groups that look real (see "Fake reports" below);
2. lets Claude Code reproduce the crash with a test and fix it, in a job whose GitHub token can only read;
3. runs build, lint and tests again itself, instead of trusting the model;
4. in a second job, with write access, builds its own tools from `main`, applies the patch and refuses it
   if it touches anything outside `packages/casemap`, changes `package.json` or an `expected.json`, or
   deletes or moves a test. No code from the patch runs in that job;
5. pushes a `crash-fix/...` branch, opens a pull request, and records `pr-open` on the collector.
   When there is no fix it records `needs-human` or `not-reproducible` with the model's reason.

### Turn it on

The repository owner does this; it is off until then.

1. Secrets (Settings > Secrets and variables > Actions):
   - `ANTHROPIC_API_KEY`: create a key for this workflow only, in a workspace with a spending limit
     (see "Risks" below);
   - `CASEMAP_COLLECTOR_URL` (for example `https://errors.your-domain.com`);
   - `CASEMAP_COLLECTOR_ADMIN_TOKEN`.
   GitHub hides secrets from forks and from logs; never paste them into a chat or a file.
2. Settings > Actions > General > Workflow permissions: tick "Allow GitHub Actions to create and approve
   pull requests" (the workflow only creates them).
3. Variables: `CRASH_FIX_ENABLED` = `true`; optionally `CRASH_FIX_MIN_SOURCES` (default `2`).
4. Actions > Fix casemap crashes > Run workflow, to try it once.

Each run handles at most one crash group and lets Claude Code take up to 60 turns
(`claude-opus-5-5`); that is the cost of one run when there is something to fix, and nothing otherwise.

Pull requests opened with the workflow's token do not start CI on their own (a GitHub rule): push a
commit or close and reopen the pull request to run it.

### What is public

The repository is public. The pull request holds the group's counts, versions and platforms and the
model's own description of the cause and the fix, not the raw report. The raw report is only read
inside the first job (and sent to the Anthropic API as part of the task). The job passes on a patch,
the model's result and counts as an artifact kept one day; on a public repository, signed-in GitHub
users can download artifacts.

### How the API key is kept from the model

The tests the model writes are code from an untrusted source, so the job keeps the key out of
reach of both the model and those tests:

- the key is written to a file only root can read, and a small proxy run as root
  ([`key-proxy.ts`](src/key-proxy.ts)) adds it to requests. Claude Code gets the proxy's local address and a
  placeholder key. The proxy forwards only `/v1/messages` and at most 300 requests a run;
- Claude Code can read and edit files and run one command, `casemap-checks`: a root-owned script that
  runs build, lint and tests in a Docker container with no network, no secrets, and only the
  repository folder mounted. No web tools, no `git`, no other shell command;
- after the model, nothing runs from the repository folder on the runner: the job's own tools were
  copied to a root-owned folder beforehand, `.git/config` and hooks are restored before `git` runs,
  and the secret scan runs as root, reading the secrets from root's file instead of the environment;
- before anything leaves the job, the patch, result and note are scanned for the key, the collector
  token, and anything shaped like an Anthropic or GitHub token. One hit and nothing is uploaded. The
  publish job scans again;
- the job that can write to the repository never runs the patched code.

Still create a key for this workflow only, in a workspace with a spending limit, so that a
mistake in this design costs little. Rotate it if anything looks wrong.

### Fake reports

Anyone who knows the collector URL (and the ingest token, if casemap users are given one) can send
reports. They cannot all be stopped: a report is anonymous by design. They are made cheap to ignore
and hard to use:

- per-network limits (10 a minute, 200 a day) and a daily cap, so a flood fills up nothing;
- a group is only worked on when at least `CRASH_FIX_MIN_SOURCES` networks (default 2) reported it,
  when it names a casemap version that exists (not newer than the repository), and when its stack has
  frames inside casemap. Groups that fail are listed with the reason and left alone;
- the task gives the model the error name (checked), the first 300 characters of the message on one
  line, and only stack frames inside casemap; it is fenced and marked as data, and the prompt says
  not to follow it;
- the publish job refuses patches outside `packages/casemap`, changes to `package.json` or an
  `expected.json`, and deleted or moved tests; a person reviews every pull request and nothing merges
  by itself.

A determined sender with access to several networks can still get a made-up crash looked at. The
worst outcome is a wasted run (bounded by the request limit) and a pull request you close.
