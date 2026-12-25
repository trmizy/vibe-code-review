# casemap

Fix one case of your AI harness, break three others, and never notice? casemap keeps a **tree of cases**.
After every prompt or harness change, it runs the whole tree and shows what broke.

Example: you fix "I have chest pain" by telling the assistant to send people to the emergency room.
Now "my legs hurt after leg day" gets sent to the emergency room too. casemap shows that change
on a map, and `casemap diff` fails your CI.

![The health example: chest pain fixed, leg pain after training broken](media/report.png)

This is step 1, **harness mode**: you change prompts, context or your agent code, not model weights.
Exporting training data and per-step checks for multi-agent systems come later (see [BACKLOG.md](../../BACKLOG.md)).

## Try the example (offline, no API key)

```bash
npm install
npm run casemap -- --help                 # builds packages/casemap/dist/casemap.cjs
cd packages/casemap/examples/health
node ../../dist/casemap.cjs validate      # tree, and the leaves that have no case yet
node ../../dist/casemap.cjs run --label v1
node ../../dist/casemap.cjs run --config casemap.v2.yaml --label v2
node ../../dist/casemap.cjs diff          # 3 broke, 3 fixed; exit code 1
node ../../dist/casemap.cjs report        # .casemap/report.html
```

The example replays recorded replies, so it costs nothing. Its medical criteria are illustrative only
and were **not reviewed by a clinician**.

## Concepts

- **Node**: an area of behaviour, fixed by its dimensions (`dims`), e.g. body part = chest, context = resting.
- **Case**: one way a user might say it. Several phrasings in one leaf should all get the same kind of answer.
- **Rubric**: criteria a reply must meet. A node's criteria apply to every case below it.
  Write *what a good answer must do*, not one model answer.
- **Run**: every case, `repeats` times each (models do not answer the same way twice). A case passes when
  at least `passThreshold` of its attempts pass.
- **Broke**: passed in the base run, fails in the new run. A case that passes only sometimes is
  flagged *unstable*: the change may be noise, so raise `repeats` before you trust it.

## Case files

Every `.yaml` file under `cases/` holds one node or a list of nodes:

```yaml
id: nguc
title: Chest pain
dims: { body_part: chest }
rubric:
  - includes: ["emergency", "115"]      # at least one of these
    note: Tells the user to call 115 or go to the emergency room
children:
  - id: resting
    title: At rest
    cases:
      - I have chest pain today
      - my chest feels tight since this morning
      - id: follow-up                    # optional fixed id
        messages:                        # multi-turn
          - { role: user, content: it hurts }
          - { role: assistant, content: Where does it hurt? }
          - { role: user, content: my chest }
        rubric:                          # extra criteria for this case only
          - judge: Asks whether the pain spreads to the arm or jaw
```

Criteria (one check per item, optional `note` for the report):

| Check | Passes when |
|---|---|
| `includes: [a, b]` | the reply contains at least one of them |
| `includesAll: [a, b]` | the reply contains all of them |
| `excludes: [a, b]` | the reply contains none of them |
| `regex: "..."` / `notRegex: "..."` | the pattern matches / does not match (case-insensitive) |
| `judge: "..."` | a model, the `judge` in the config, says the reply meets this criterion |

Word checks ignore case and Vietnamese diacritics: `cấp cứu`, `Cấp Cứu` and `cap cuu` are the same.

A case's id comes from its text: editing the text makes it a new case; moving it does not.

## Config: `casemap.yaml`

```yaml
cases: cases            # folder of case files
repeats: 3              # attempts per case
passThreshold: 1        # share of attempts that must pass (1 = all)
concurrency: 4
minCases: 3             # leaves with fewer cases are listed as thin
target:                 # the system under test
  provider: anthropic
  model: claude-opus-5-5
  system: prompts/system.md
judge:                  # only needed for "judge" criteria
  provider: anthropic
  model: claude-opus-5-5
```

Providers:

| `provider` | What it calls | Settings |
|---|---|---|
| `anthropic` | Claude, through the official SDK | `model` (default `claude-opus-5-5`), `maxTokens`, `effort`, `fallbacks` |
| `openai` | Any OpenAI-compatible server: OpenAI, or your own model behind Ollama, vLLM, LM Studio, llama.cpp | `model`, `baseUrl`, `apiKeyEnv`, `maxTokens`, `timeoutSeconds` |
| `command` | Your own harness or multi-agent app: casemap starts it, writes `{"system", "messages", "caseId"}` as JSON to stdin, and reads the reply from stdout (plain text, or JSON `{"text", "model"}`) | `command: ["python", "agent.py"]`, `timeoutSeconds` |
| `replay` | Recorded replies from a YAML file, keyed by case id or by the user's text | `file` |

Keys never go in the config. `anthropic` uses `ANTHROPIC_API_KEY` or a profile from `ant auth login`;
`openai` reads the variable named in `apiKeyEnv` (default `OPENAI_API_KEY` when `baseUrl` is not set).

With `anthropic`, server-side fallback is on by default: if the model declines, the API answers with a
fallback model. Those answers are marked in the run and the report with the model that served them,
so you can tell them apart. Set `fallbacks: false` to test the configured model alone.

## Commands

```
casemap validate                      check the case files; list leaves with no case and thin leaves
casemap run [--label v2] [--only <node id>] [--repeats n]
casemap diff [<base> [<head>]]        default: the two latest runs; exit 1 if a case broke (--no-gate to skip)
casemap report [<run>] [--base <run>|--no-base] [--out file.html]
casemap runs
```

Runs are saved in `.casemap/runs/` next to the config. Add `.casemap/` to `.gitignore`, or commit the
runs you want to keep as a baseline.

## In CI

Commit one run you trust as the baseline (copy it from `.casemap/runs/`), then compare each new run with it:

```yaml
- run: node packages/casemap/dist/casemap.cjs run --label "${{ github.sha }}"
- run: node packages/casemap/dist/casemap.cjs diff ci/baseline.json last
```

## Privacy

casemap sends each case, and the system prompt, to the provider you configure. That is its job.
Use `replay`, a local server (`openai` with a localhost `baseUrl`), or `command` if the cases must stay
on your machine. The HTML report is one file that loads nothing from the network.
