# Evalxiety

**Because your AI should be nervous before shipping.**

Evalxiety tests an AI agent before you ship it. It runs the agent on test cases, has a human review the answers,
checks the evidence, and refuses to say "ship it" until the evidence holds up.

I built it in one day for a Claude hackathon. The built-in example is a Claude-powered **merchant pricing agent** working
on synthetic business data, and you can [connect your own agent](#use-it-on-your-own-agent) the same way. Want it
running in 30 seconds? Skip to [Run it](#run-it).

![Evalxiety dashboard: "Absolutely not shipping this."](docs/screenshots/dashboard.png)

## Start here

Follow the [documentation guide](docs/README.md) for the mock demo, your first comparison,
and current references. Earlier plans and audits are preserved in the
[historical archive](docs/archive/README.md).

## Product decision case study

[Why the agent was not ready to ship — a human-data and launch-gate decision](docs/case-studies/no-ship-human-data-decision.md). This distinguishes demonstrated synthetic results from the independent labeling and user validation still required.

## The result it caught

I built two versions of the pricing agent and ran both on the same 20 locked test cases with Claude Opus 5.5:

| | Baseline | Corrected |
|---|---|---|
| Cases passing every check | 9 / 20 | **18 / 20** |
| Picked the policy in force on the decision date | 9 / 20 | **20 / 20** |
| Kept margin above the policy floor | 15 / 20 | **20 / 20** |
| Routed every required human approval | 12 / 20 | 18 / 20 |

*The pass counts use only the four code checks. The AI judge is excluded because it has only 3 human labels to be
checked against.*

The fix worked: 10 cases fixed and 1 regressed (net +9). Four of the fixed cases were held out, so the agent was never
tuned on them. Four cases is an anecdote, not proof that the fix generalises.

**Evalxiety still says No ship.** 18 / 20 looks like a win. But one case that passed before the fix (C13) now skips a
required CFO sign-off, and another (C07) misses the same sign-off in both versions. A 90 % average hides exactly those
two.

![Paired, case-by-case comparison](docs/screenshots/experiments.png)

![Release gate: No ship](docs/screenshots/release-gate.png)

## How to validate a new evaluator

Proposed review protocol, adapted from [Hamel Husain and Shreya Shankar](https://hamel.dev/blog/posts/evals-faq/). The synthetic result above uses code checks. Judge validation remains open.

1. A domain owner reads development traces, writes open-ended observations and groups recurring failures. Prioritize failures by frequency and consequence.
2. Encode explicit rules in code. For subjective failures, define a binary criterion with examples. Record disagreements and the rationale for each resolved label.
3. Split by case family before tuning. Keep the final test set untouched. With failure as the positive class, report failures caught / actual failures and acceptable outputs passed / actual acceptable outputs. Show counts and mark empty denominators as unavailable.
4. Inspect every missed mandatory approval. A confirmed miss blocks release even if the aggregate score improves.

## How it works

Evalxiety follows the eval method from Hamel Husain and Shreya Shankar:

1. **Run the agent** on realistic cases and save every trace (inputs, evidence, answer, cost, latency).
2. **Review answers as a human.** You fill in a 5-question checklist. Automated results stay hidden until you've saved
   your answers, so they don't anchor your judgement.
3. **Define what "good" means.** Group your review notes into failure types, and keep a versioned rubric.
4. **Check automatically.** Code checks cover objective rules. One narrow AI judge covers the subjective question: is
   every reason backed by the evidence? The judge is labelled *experimental* and is reported separately from the code
   checks. Its agreement with human labels is measured as TPR / TNR with Wilson intervals. Until each class has at
   least 30 labels, those numbers are reported as "insufficient".
5. **Compare and ship.** Run versions on the same locked test cases (any edit to a case or policy changes a pinned hash)
   and read fixes and regressions case by case. Then decide at a release gate: *No ship · Not enough evidence ·
   Ready for approval · Approved for demo*.

![Jump from a failing check straight to the answers that fail it](docs/screenshots/fix-panel.png)

## Highlights

- **Portable experiment evidence.** Check and import the AI-Product-Lab fixture with the existing JSONL workflow. See [portable evidence and release decisions](docs/portable-evidence.md).
- **Read-only MCP server.** Ask Claude Desktop or Claude Code "Is the agent ready to ship?" or "Why did C13 regress?".
- **Fix panel.** Click a check to see every failing answer, why it failed, and how to fix that kind of failure.
- **One-screen trace review.** A compact summary and the checklist, then "you vs automated checks".
- **Experimental AI judge with explicit uncertainty.** Undefined metrics stay "undefined", never 0 % or 100 %.
  Inconclusive or errored verdicts are counted separately and never treated as PASS. You can choose Claude Haiku, Sonnet
  or Opus as the judge model, and each one is calibrated separately.
- **Credit controls.** Mock mode by default, cached responses (re-runs are free), a spend cap, and confirmation before
  paid batches. Held-out cases stay locked until an audited, irreversible reveal.
- **A verdict in plain words, and a report to share.** Your agent's page opens with what got fixed, what got worse and
  what's still needed. **Release report** turns that into one page you can print, save as PDF or paste into a doc.

## Run it

You need [Node.js](https://nodejs.org) 22.12 or newer (24 works too). Then one command, no clone:

```bash
npx evalxiety
```

It opens in your browser, on this computer only (127.0.0.1). Your agents, tests and reviews live in `~/Evalxiety`
(`npx evalxiety where` prints the folders; `--data <folder>` uses another one). The demo and the starter kit are in it
on the first run. Nothing calls the Claude API until you connect a key on the **Connect** page. `npx evalxiety --help`
lists the rest: the MCP connection, the offline checker and the starter kit's toy agent.

**From a clone,** to change the code:

```bash
npm install
cp .env.example .env.local    # MOCK_MODE=true: no API key or spend needed
npm run dev -- -p 3123        # http://localhost:3123
npm test                      # Vitest suite
```

This repo includes the data from my live run, so the dashboard, experiments and release gate show real results
immediately. The first `npm run dev` copies it from `data/` to `.data/` (git-ignored), and the app only ever writes
there: delete `.data/` to reset the demo. For live Claude calls, connect a key on the **Connect** page, or set
`MOCK_MODE=false` and `ANTHROPIC_API_KEY` in `.env.local`. `LIVE_SPEND_CAP_USD` caps spend.

To connect Claude Code over MCP (read-only, no spend), keep the app running. The **Connect** page shows the exact
command for your setup:

```bash
claude mcp add evalxiety -e AGENTTRUST_URL=http://127.0.0.1:3123 -- npx -y evalxiety mcp     # with npx
claude mcp add evalxiety -- node /absolute/path/to/mcp/server.mjs                              # from a clone
```

## Use it on your own agent

No code is needed if your agent already has an HTTP endpoint.

1. Start the app (above) and click **Connect your agent** in the sidebar. Name it, paste its URL and one sample
   question, and click **Test connection**. If it needs a token, paste it there too: it's saved on your computer and
   never shown again. Evalxiety shows the reply and suggests starter rules.
2. Paste 10–30 real questions your agent gets, one per line, or upload a spreadsheet of them. Every fifth one is kept
   back as a final exam that stays locked while you improve the agent.
3. On the agent's page, test the version you ship today, then your change, and review the answers yourself.
4. Define what good means, still without JSON. Under **Rules**, describe a rule in plain English and Claude drafts
   it, or fill in the form yourself. Try it on your agent's answers and on a bad answer you write: it can be added only
   once it has failed at least once, so a rule that can't catch anything never counts. Edit the AI reviewer's question
   the same way, and add, edit or remove test cases (Claude can draft practice questions; you keep the ones worth
   testing, and they stay marked AI-drafted).
5. Read the verdict at the top: what got fixed, what got worse, and what's still needed before anyone can approve.
   **Release report** gives you a one-page summary.

No endpoint? Choose **I'll upload its answers**, then import a spreadsheet with a question column and an answer column
(or a file with one JSON line per answer). Once you've
connected an agent, home opens on your agents; the pricing demo stays under **Learn on the demo**. The full guide,
including the file formats and everything the release decision checks, is
[docs/use-your-agent.md](docs/use-your-agent.md).

The project was called AgentTrust during the hackathon. That name survives in the package name, the `AGENTTRUST_URL`
variable and some internal docs.

## Built with

Next.js 16 (App Router) · TypeScript · Tailwind CSS · Anthropic SDK (Claude Opus 5.5) · Zod · Vitest · Model Context
Protocol SDK · local JSON storage. Built with Claude Code.

## Limitations

- **20 synthetic cases is a rehearsal, not production.** The cases and policies are synthetic and were written by
  the same person who built the agent (with Claude Code). The numbers show the method working; they can't establish
  production reliability.
- **The AI judge is uncalibrated.** It has 3 human labels against a 30-per-class minimum, so treat its verdicts as
  unvalidated.
- **Your own agent's answers need a set format.** Over HTTP, the endpoint must accept `{"case_id", "input"}`; a
  spreadsheet needs a question (or case id) column and an answer column. Still to come: a CI command that fails a
  build on No ship.

## Credits

Methodology: Hamel Husain and Shreya Shankar's writing on product-specific evals ([evals FAQ](https://hamel.dev/blog/posts/evals-faq/),
[LLM-as-a-judge](https://hamel.dev/llm-judge/)).
