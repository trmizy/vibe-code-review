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

## Record what was done about a group

```bash
curl -X POST -H "Authorization: Bearer $COLLECTOR_ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"fingerprint": "abcdef0123456789", "status": "ignored", "version": "0.0.1", "note": "not a bug"}' \
  https://errors.your-domain.com/v1/status
```

`status` is `pr-open`, `needs-human`, `not-reproducible` or `ignored`, with the casemap `version` current
at the time, and optionally `url` (https) and `note`. It shows on the group in `/v1/groups` and is kept
in `status.json` in the data folder. A group handled at version X comes back when a version newer than X
still crashes the same way; an `ignored` group never comes back.

## Automatic fix proposals (GitHub Actions)

[`.github/workflows/crash-fix.yml`](../../.github/workflows/crash-fix.yml) turns crash reports into pull
requests that a person reviews. It never merges anything. Once a day (or when you start it by hand) it:

1. asks the collector for the most frequent crash group that needs work;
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
2. Settings > Actions > General > Workflow permissions: tick "Allow GitHub Actions to create and approve
   pull requests" (the workflow only creates them).
3. Variables: `CRASH_FIX_ENABLED` = `true`.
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

### Risks

Anyone who knows the collector URL (and the ingest token, if casemap users are given one) can send a
fake report written to manipulate the model. The defences, none of them complete:

- the report is fenced and marked as data in the task, and the prompt tells Claude Code not to follow it;
- Claude Code has no web tools and no `git`, and can only run `npm run build`, `lint`, `test` and vitest;
- the job that runs the model and the tests has a read-only GitHub token and no checkout credentials;
- the job that can write never runs the patched code and refuses patches outside `packages/casemap`;
- a person reviews every pull request; nothing merges by itself.

What remains: the tests the model writes run in the first job, which holds `ANTHROPIC_API_KEY`, so a
successful manipulation could leak that key. Hence a dedicated key with a spending limit, and rotate it
if a pull request looks wrong. Review these pull requests like any outside contribution.
