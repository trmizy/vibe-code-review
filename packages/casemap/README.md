# casemap

Fix one case of your AI harness, break three others, and never notice? casemap keeps a **tree of cases**.
After every prompt or harness change, it runs the whole tree and shows what broke.

Example: you fix "I have chest pain" by telling the assistant to send people to the emergency room.
Now "my legs hurt after leg day" gets sent to the emergency room too. casemap shows that change
on a map, and `casemap diff` fails your CI.

![The health example: chest pain fixed, leg pain after training broken](media/report.png)

It covers three ways of working on an AI system:

- **Harness**: you change prompts, context or agent code. `run`, `diff`, `report`.
- **Training**: you change the weights. `export` writes training data and keeps whole leaves out, so you can tell a learned rule from memorised cases ([Training data](#training-data-export)).
- **Multi-agent**: rules on each agent and tool, not only the final reply, and which step broke first ([Multi-agent systems](#multi-agent-systems)).

What is still missing is in [BACKLOG.md](../../BACKLOG.md).

## Install (test release)

casemap is one file that runs on Node.js 18 or newer, with nothing else to install. Download
`casemap.cjs` from the latest
[casemap release](https://github.com/trmizy/vibe-code-review/releases?q=casemap&expanded=true)
(the release lists its SHA-256), then:

```bash
node casemap.cjs --help
```

It is an early test version. If something goes wrong, `node casemap.cjs feedback "what happened"`
tells the maintainers, and `CASEMAP_REPORT=on` sends them crash reports (see
[Crash reports and feedback](#crash-reports-and-feedback-opt-in)). Nothing is sent otherwise.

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

`examples/agents` is a two-agent assistant (triage, then responder) that reports its steps.
`casemap.v2.yaml` runs a "refactored" triage; `diff` then shows two chest-pain cases broke and that
they fail first at the triage step.

## Concepts

- **Node**: an area of behaviour, fixed by its dimensions (`dims`), e.g. body part = chest, context = resting.
- **Case**: one way a user might say it. Several phrasings in one leaf should all get the same kind of answer.
- **Rubric**: criteria a reply must meet. A node's criteria apply to every case below it.
  Write *what a good answer must do*, not one model answer.
- **Run**: every case, `repeats` times each (models do not answer the same way twice). A case passes when
  at least `passThreshold` of its attempts pass.
- **Error**: an attempt that got no reply (rate limit, network, crash). It counts neither as pass nor as
  fail; a case with no reply at all is ERROR, `run` exits with 1, and `diff` leaves it out of
  "broke" and "fixed" (listed as *not compared*).
- **Broke**: passed in the base run, fails in the new run. `diff` also says whether it is likely to be
  real or may be the model answering differently ([Broke or noise?](#broke-or-noise)).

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
| `calls: [a, b]` | the agents or tools named all ran (needs a trace, see [Multi-agent systems](#multi-agent-systems)) |
| `notCalls: [a, b]` | none of them ran |
| `order: [a, b, c]` | they ran in this order (others may run in between) |
| `calledWith: {search: {lang: vi}}` | at least one call of the tool had these arguments ([Tool arguments](#tool-arguments)) |
| `notCalledWith: {book: {confirm: true}}` | no call of the tool had these arguments |
| `maxCalls: {search: 3}` | each named agent or tool ran at most that many times (0 allowed) |
| `maxSteps: 20` | the whole trace has at most that many steps |

Add `step: <name>` to a text or judge check to apply it to what that agent or tool produced, instead of the final reply.

Word checks ignore case and match whole words only (`lung` does not match `lunge`; use `regex` for partial matches).
Diacritics:

- A word written **with** diacritics must match them: `nghỉ` (rest) does not match `nghĩ` (think), and `cấp cứu` does not match `cap cuu`.
- A word written **without** diacritics matches both spellings: `cap cuu` matches `cấp cứu` and `cap cuu`.

Vietnamese has two tone placements for some words (`hòa`/`hoà`, `khỏe`/`khoẻ`): list both, or write the word without diacritics.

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
expander:               # only needed for "casemap expand" (defaults to the judge)
  provider: anthropic
  model: claude-opus-5-5
proposals: proposals    # where "casemap expand" writes proposals (must be outside "cases")
```

Providers:

| `provider` | What it calls | Settings |
|---|---|---|
| `anthropic` | Claude, through the official SDK | `model` (default `claude-opus-5-5`), `maxTokens`, `effort`, `fallbacks` |
| `openai` | Any OpenAI-compatible server: OpenAI, or your own model behind Ollama, vLLM, LM Studio, llama.cpp | `model`, `baseUrl`, `apiKeyEnv`, `maxTokens`, `timeoutSeconds` |
| `command` | Your own harness or multi-agent app (add `fingerprint`, below): casemap starts it, writes `{"system", "messages", "caseId"}` as JSON to stdin, and reads the reply from stdout (plain text, or JSON `{"text", "model", "trace"}`) | `command: ["python", "agent.py"]`, `timeoutSeconds`, `record` (see "When your app reports no steps") |
| `replay` | Recorded replies from a YAML file, keyed by case id or by the user's text | `file` |

casemap can only see the prompt when it sends it (`system`). When the prompt is built inside your app,
list the harness files in `fingerprint` so each run records a hash of them, and `diff` says
"harness code changed" (uncommitted edits count; `node_modules`, `.git` and build folders are skipped):

```yaml
target:
  provider: command
  command: ["node", "casemap/adapter.mjs"]
  fingerprint: ["../ai-service/src"]
```

Keys never go in the config. `anthropic` uses `ANTHROPIC_API_KEY` or a profile from `ant auth login`;
`openai` reads the variable named in `apiKeyEnv` (default `OPENAI_API_KEY` when `baseUrl` is not set).

With `anthropic`, server-side fallback is on by default: if the model declines, the API answers with a
fallback model. Those answers are marked in the run and the report with the model that served them,
so you can tell them apart. Set `fallbacks: false` to test the configured model alone.

## Commands

```
casemap validate                      check the case files; list leaves with no case and thin leaves
casemap run [--label v2] [--only <node id>] [--repeats n]     exit 1 if a case got no reply
casemap run --dry-run [--only <node id>] [--repeats n]       count the model calls, send nothing
casemap diff [<base> [<head>]]        default: the two latest runs; exit 1 if a case broke
             [--no-gate] [--ignore-noise]   never exit 1 / exit 1 only for broke cases unlikely to be chance
casemap try <proposal file> [--kept] [--repeats n] [--dry-run]
casemap report [<run>] [--base <run>|--no-base] [--out file.html]
casemap runs
casemap expand <node id> [--cases 8] [--leaves 4] [--out file.yaml] [--try] [--dry-run]
casemap accept <proposal file>
casemap export [<run>] [--out dir] [--format openai|trl] [--holdout <node id>]... [--holdout-share 0.2]
               [--per-case 1] [--max-per-leaf n] [--base <run>] [--include-fallback] [--no-system] [--step <name>]
casemap diff <base> <head> --split <export dir>
```

A run can be named by its `--label` (the latest run with that label), `last`, `prev`, its id or the start of it, or a file path:
`casemap diff baseline after-fix`.

### Broke or noise?

First, a case can break because the **rules** changed, with the same replies: you added `maxCalls`,
say. `diff` compares each node's criteria in the two runs and says `criteria changed` in its header;
cases and nodes under a changed node are marked `(rules changed)`, not "maybe noise".

A model does not answer the same way twice, so a case can go from 3/3 to 1/3 with nothing changed.
For every broke or fixed case, `diff` works out how often a change that big would happen by chance
alone (Fisher's exact test on the attempts of both runs), and does the same for all the cases of
its node pooled, since they are ways to say the same thing. A case is **maybe noise** when neither
is at or below 5%:

```
Of the 7 broke, 6 are unlikely to be chance; 1 may be noise (the model answering differently, not your change). Raise repeats to tell.
  ...
  b  "b1"  3/3 -> 1/3  (may be noise: a change like this happens by chance 20% of the time)
```

What that means in practice:

- With `repeats: 1`, one case going 1/1 -> 0/1 is a coin flip (50%). Five cases of one leaf all doing
  it are not (0.4%): pooling is why a leaf with several ways to say it is worth more than one case.
- With `repeats: 3`, 3/3 -> 0/3 is just at 5%; 3/3 -> 1/3 is 20%. Use 5 or more where you need to be sure.
- Nodes where something broke get the same figure in "By node", except nodes where cases also got
  fixed (the two would cancel out).
- With many cases, about 1 in 20 changes that are really noise still come out "unlikely to be chance".
  Treat the figure as a guide to where to look first.

`diff` exits with 1 when any case broke. With `--ignore-noise` it exits with 1 only for broke cases
that are unlikely to be chance, which suits a CI job that should not fail on model noise.

Before a run that costs money, `casemap run --dry-run` prints how many calls it would make: cases x
repeats to the target, plus up to one judge call per `judge` rule per attempt. Calls your harness makes
inside each request (several agents, embeddings) are not visible to casemap and not counted.

Runs are saved in `.casemap/runs/` next to the config. Add `.casemap/` to `.gitignore`, or commit the
runs you want to keep as a baseline.

## Multi-agent systems

A wrong final answer says something broke, not where. If your system has several agents or tools,
let the `command` adapter return the steps it took:

```json
{
  "text": "Hãy gọi 115 ngay.",
  "trace": [
    { "name": "triage", "type": "agent", "input": "đau ngực quá", "output": "level: emergency" },
    { "name": "exercise_search", "type": "tool", "input": { "query": "chest" }, "output": [] },
    { "name": "responder", "type": "agent", "output": "Hãy gọi 115 ngay." }
  ]
}
```

`name` is how rules refer to a step (`agent` or `tool` work as keys too). `input` and `output` may be
text or JSON (a tool's arguments may also come as `args` or `arguments`, as JSON or JSON text); each is kept up to 20,000 characters, and up to 200 steps. Then write rules on the steps:

```yaml
rubric:
  - calls: [triage]                 # triage must run
  - order: [triage, responder]      # and before the responder
  - notCalls: [exercise_search]     # no exercise search for chest pain
  - maxCalls: { triage: 1 }         # triage runs once, not in a loop
  - maxSteps: 12                    # no runaway loop of any kind
  - step: triage                    # what the triage agent said
    includes: [emergency]
  - step: responder
    judge: tells the user to call emergency services
  - includes: ["115"]               # the final reply, as before
```

`maxCalls` and `maxSteps` catch loops, retries and the same context read several times in one
turn; they fail with the count (`search ran 7 times (at most 3)`). casemap keeps at most 200 steps of
a trace, so a count of 200 is shown as "200 or more".

A `step` rule looks at every output of that step, joined. If the step did not run, an `includes`,
`regex` or `judge` rule on it fails, and an `excludes` or `notRegex` rule passes (it said nothing).
Names match ignoring case. Without a trace, the trace rules fail with a message that says so.

`run` and `diff` then say where failing cases fail, and the **earliest failing step** in each case's
trace. Later agents often fail because an earlier one did, so that is where to look first:

```
BROKE (passed before, fails now):
  tro-ly/dau-nguc  "hôm nay tôi đau ngực quá"  1/1 -> 0/1
  tro-ly/dau-nguc  "dau nguc tu sang"  1/1 -> 0/1
  Where they fail now (cases): final reply 2, which steps ran 2, step "triage" 2
  Earliest failing step (look here first): step "triage" 2
```

The report lists each attempt's steps under the reply.

To train one agent, `casemap export --step triage` writes that step's input and output where every
`step: triage` rule passed (and, with `--base`, pairs with a failing output for the same input).
It needs the trace to include each step's `input`.

### Tool arguments

`calls` says a tool ran; `calledWith` also checks what it was called with. The step's input must be a
JSON object (the tool's arguments):

```yaml
rubric:
  - calledWith: { search: { lang: vi } }               # searched in Vietnamese at least once
  - calledWith:                                         # both must hold
      search: { query: { $regex: "đau ngực|tức ngực" }, filters: { region: HN } }
      book: { slot: { $exists: true } }
  - notCalledWith: { book: { confirm: true } }          # never booked without asking first
    note: asks before booking
```

- Only the arguments you write are compared; others may be there. Objects nest (`filters.region`).
- A list matches when each item you list is in it: `tags: [urgent]` matches `["cardio", "urgent"]`.
- Values compare as text, exactly (`5` matches `"5"`; `vi` does not match `VI`). For anything looser
  use `{ $regex: "..." }`, which ignores case.
- `{ $exists: false }`: the argument must not be there; `{ $exists: true }`: it must, any value.
- `calledWith` passes when one call matches; when none does, it says why for each call
  (`search ran 2 time(s), never with lang=vi (lang: expected "vi", got "en")`).
  `notCalledWith` fails when any call matches. A call whose input is not a JSON object never matches.

### When your app reports no steps: `record`

Many apps answer over HTTP with the final reply only. casemap can still see the steps by listening
between the app and its model: the app sends its model calls to casemap, casemap passes them on to
the model server unchanged and writes down what went by.

```yaml
target:
  provider: command
  command: ["node", "scripts/ask.js"]      # sends the case to your app, prints the reply
  record:
    upstream: http://localhost:11434      # where the model really is (Ollama, vLLM, OpenAI, Anthropic...)
    port: 8790                            # casemap listens on 127.0.0.1:8790 (default)
```

Then point the app's model address at `http://127.0.0.1:8790`, the same way it points at the model
now, changing only the host and port (`http://localhost:11434/v1` becomes `http://127.0.0.1:8790/v1`).
The address is also in `CASEMAP_RECORD_URL` for your command.

Each attempt's trace then holds:

- a step `model` for each model call, with what the model said (or `error: ...` when the call failed);
- a step per tool the model asked for, named after the tool, with its arguments as `input` and, once
  the app sends the result back to the model, the result as `output`.

So every trace rule works, for example `maxCalls: { getUserFitnessContext: 1 }`, `calledWith`, and
`maxCalls: { model: 3 }` for at most three model calls per turn. While recording, a case that made no
model call gets an empty trace: "nothing ran" is a finding, so `notCalls` passes and `calls` fails
with the step's name, instead of every trace rule failing for lack of a trace.

**Tools your app runs itself.** casemap sees only what passes between the app and the model, so a
tool the app calls in its own code (not one the model asked for) is not in the trace. Have the app
post such steps to `CASEMAP_RECORD_URL` + `/__casemap/steps`, one step or a list, in the trace format
(`{"name": "findPTCandidates", "type": "tool", "input": {...}, "output": ...}`). They are timed on
arrival and placed between the model calls in the order they happened; nothing posted there goes to
the model server. Outside a casemap run, nothing listens, so the app should ignore a failed post.

**Order.** Every recorded step carries its start time (`at`). Steps the app reports in its own reply
are merged in time order when each has a start time (`at`, `startedAt`, `time` or `ts`: milliseconds,
seconds or an ISO time); without times they come first, then the recorded ones.

**Calls after the reply.** A model call the app makes after it has replied ends between cases and is
counted, not added to a trace. `settleMs: 500` under `record` keeps listening that long after each
reply, so such calls land in the right case. After the run casemap says how many came between cases, `0 stray` included.

- Understood: OpenAI chat completions and Responses (OpenAI, Ollama's `/v1`, vLLM, LM Studio,
  llama.cpp...), Anthropic Messages, Ollama's `/api/chat`; streamed or not. Other calls (embeddings,
  model lists) pass through and are not steps.
- Cases run one at a time while recording, so each model call belongs to the case being run.
  A call that ends between cases is counted and reported, not added to a trace.
- Headers, and so keys, are passed on to the model server and never written down. Tool arguments
  and results are, as they are part of the trace (they stay in your `runs` folder).
- casemap listens on 127.0.0.1 only. `host: 0.0.0.0` lets an app in a container reach it, and also
  lets any machine that can reach yours use your model server through it.

After a run, casemap names the steps your rules refer to that appeared in **no** trace, for example
`Never seen in any trace of this run: getTodaySchedule`. Rules that say such a step did not run
(`notCalls`, `notCalledWith`, `maxCalls`, `excludes` on the step) then pass without evidence: check the
name, or make the app report the step.

To check the setup before a run, `casemap record` listens and prints each call as it goes by:

```
$ casemap record
Listening on http://127.0.0.1:8790, passing calls on to http://localhost:11434.
qwen3 812ms  asks for getUserFitnessContext({"userId":1}), getUserFitnessContext({"userId":1})
qwen3 640ms  2 tool result(s) in, "Bạn nên nghỉ ngơi và chườm ấm."
```

## Growing the tree: `expand` and `accept`

A fix that works for "chest pain" can still fail for the same pain said another way, or for the
situation next to it. `casemap expand <node id>` asks the `expander` model for both:

- **other ways to say the node's cases**, so the same criteria apply, each in a style the request
  assigns it: no diacritics, abbreviations and texting, typos, vague or roundabout wording, a long
  story, regional words, mixed languages, a few words. When the node has situations under it, the
  model may place a case in one of them (`situation:` in the proposal), so that situation's criteria
  apply to it too;
- **related situations the tree does not have yet**, each changing one dimension (or adding one),
  including a look-alike that needs a different answer and one where a warning sign changes what a good
  answer must do. Each comes with a title, dims, what changed, how a good answer differs, draft criteria
  and a few cases.

The model sees the node's path and dims, the criteria it inherits (never those of the situations
under it; each rule with the values it checks, its note and the step it reads), the cases already there and where each sits, the situations under it and next to it, so
it does not repeat them. `expand --dry-run` prints that request and sends nothing, so you can check
it holds nothing private before it goes to the model. Cases already in the tree (ignoring case and
accents) and situations whose title the tree already has are left out. The command lists each item
it left out or changed, with the reason. A draft criterion casemap cannot read stays in the file
under `rejected:`, with the reason, to fix and move into `rubric:` or delete; a plain sentence is
read as a `judge` criterion, and an object with two rule kinds is split into two criteria. Examples
in the request use the tree's real step names and one of its `calledWith` rules, and list the words
its rules check in each step's output; a draft that checks other words, or a step no rule names, is
kept but flagged (often a space where the step writes an underscore). When most cases are in
Vietnamese, the request names the language.

Nothing goes into the tree yet. The result is a proposal file in `proposals/` where every item has
`keep: false`.

Before you review, `casemap try <file>` (or `expand --try`) runs the proposed cases on the system
under test, with the criteria they would get in the tree: the node's inherited ones for new ways to say
it, the parents' plus the draft ones for new situations. Each item gets a `tried:` entry with how many
attempts passed, which criteria failed and the start of a reply; the console lists the ones that
already fail. Those show a gap and are usually worth keeping; a case that passes adds little. For a new
situation, a fail can also mean the draft criterion is wrong: read the reply. `--kept` tries only the
items marked `keep: true` (after you edit them), `--dry-run` counts the calls first. Results are not
saved as a run, so `diff` is unaffected. Comments you add to the file are not kept when `try`
rewrites it.

Read it, set `keep: true` on what you want, edit anything (text, ids, dims, criteria),
then run `casemap accept <file>`. That writes only the kept items to a new file in `cases/added/`,
as `attach:` entries that add to existing nodes; the files you wrote by hand are never changed.
If the result would not load (for example an id you edited is invalid), nothing is added.
A file in the cases folder can use `attach` the same way:

```yaml
- attach: dau/nguc/nghi        # full id of an existing node
  cases:
    - tui bi dau nguc tu sang
- attach: dau/nguc
  children:
    - id: lan-tay-trai
      title: Đau lan ra tay trái
      rubric: [{ includes: ["115"] }]
      cases: [đau ngực lan xuống tay trái]
```

An attach entry may hold `cases` and `children`, not a `rubric`: a node's own criteria stay where they
were written.

The criteria of new situations are drafts written by a model. Have someone who knows the domain check
them before you rely on them; for health topics, that means a clinician.

## Training data: `export`

When you want to train a model rather than patch a prompt, `casemap export [<run>]` turns a run into
training files (in `.casemap/export/<run id>/` unless you pass `--out`):

| File | What is in it |
|---|---|
| `train.jsonl` | One sample per case: the conversation and an answer that met every criterion, as `{"messages": [...]}` (system prompt first, unless `--no-system`) |
| `preference.jsonl` | Pairs: a passing and a failing answer to the same case, from the same run (with `repeats` above 1) or from an older run given with `--base`. OpenAI form (`input`, `preferred_output`, `non_preferred_output`) or, with `--format trl`, `prompt` / `chosen` / `rejected` |
| `heldout.jsonl` | Samples from the held-out leaves. **Do not train on these** |
| `*.meta.jsonl` | Line by line: which case and leaf each line came from, and which kinds of criteria checked it |
| `manifest.json` | The run, which leaves were held out, counts per leaf, what was left out and why |

The data files hold only the fields trainers expect, so they can be uploaded as they are.

Left out: attempts that errored, refusals, answers from a fallback model (`--include-fallback` keeps
them), answers to cases with no criteria, and repeated answers. `--per-case` keeps more than one
different passing answer per case; `--max-per-leaf` stops one leaf from drowning the others.

**Held-out leaves.** Whole leaves, not single sentences, are kept out of training. By default about 20%
(`--holdout-share`), chosen by a hash of the leaf id so the choice is the same every time, and only
leaves whose parent keeps another leaf in training. Name them yourself with `--holdout <node id>`.
After training, point `target` at the trained model, run again and compare by part of the export:

```
casemap run --label trained
casemap diff v1 trained --split .casemap/export/<run id>
```

```
By export 20261228-160729-v1 [v1]:
  Trained on        2/2 -> 2/2   0 fixed, 0 broke   (2 leaves)
  Held out          3/3 -> 0/3   0 fixed, 3 broke   (1 leaves)
  No training data  0/3 -> 3/3   3 fixed, 0 broke   (1 leaves)
```

- Trained leaves got better and held-out leaves did not: the model learned the cases, not the rule.
- Held-out leaves got better too: the rule carried over to situations it never saw.
- Cases broke outside the trained leaves: the model forgot something it knew.

Before you train, keep in mind:

- An answer that passed keyword criteria is not necessarily a good answer. The command says how many
  samples were checked only by keywords or patterns. Read them, or add `judge` criteria.
- With the `command` provider the answers came from your whole harness (retrieval, tools, other
  agents). A model trained on them sees only the conversation, without that context.
- Leaves with no passing answer give nothing to learn from. They are still measured, under "No training data".

## In CI

Commit one run you trust as the baseline (copy it from `.casemap/runs/`), then compare each new run with it:

```yaml
- run: node packages/casemap/dist/casemap.cjs run --label "${{ github.sha }}"
- run: node packages/casemap/dist/casemap.cjs diff ci/baseline.json last --ignore-noise
```

Leave out `--ignore-noise` to fail on any broke case, noise included.

## Crash reports and feedback (opt-in)

casemap can send a report when casemap itself crashes, and `casemap feedback "..."` sends a note you
write. Where they go:

| You set | Crash reports | `casemap feedback` |
|---|---|---|
| nothing | not sent (casemap says how to turn them on) | to the maintainers' collector |
| `CASEMAP_REPORT=on` | to the maintainers' collector | to the maintainers' collector |
| `CASEMAP_REPORT_URL` (your [collector](../casemap-collector/README.md), HTTPS or `http://localhost`) | to yours, with `CASEMAP_REPORT_TOKEN` if it needs one | to yours |
| `CASEMAP_REPORT=off` | not sent | not sent |

The maintainers' collector is built into released copies only; a copy built from source has none.
Your `CASEMAP_REPORT_TOKEN` is never sent to it. `--no-report` skips the crash report of one command.

A report holds the casemap version, command, Node version, platform and the error with paths, keys and
email addresses removed; feedback holds your note, cleaned the same way. Never case text, prompts,
replies or run files. The collector keeps no IP address, only a keyed hash of the network.

Whoever runs the collector decides what happens to the reports. The collector in this repository can
hand new crashes to an AI model (Claude, through the Anthropic API, in GitHub Actions) that proposes a
fix as a pull request; see [automatic fix proposals](../casemap-collector/README.md#automatic-fix-proposals-github-actions).

## Privacy

casemap sends each case, and the system prompt, to the provider you configure. That is its job.
`expand` sends the node's cases, titles and criteria to the `expander` model. `export` only writes
files on your machine; it contains the models' answers, so treat it like the runs.
Use `replay`, a local server (`openai` with a localhost `baseUrl`), or `command` if the cases must stay
on your machine. The HTML report is one file that loads nothing from the network.
