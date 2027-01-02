# Portable evidence and release decisions

[AI-Product-Lab](https://github.com/richardan01/AI-Product-Lab/issues/30)
executes controlled experiments. Langfuse collects operational traces,
annotations and scores. Evalxiety validates imported evidence, applies
release policy and surfaces disagreements for human review. An approval is
a separate, named decision on a specific evidence fingerprint.

## P0 decision record

Audited Evalxiety `main` at `dc69259b9beef809aaa4e85eaf3648058ce0cdf4`
(including the deterministic gate changes in `b517455`). The baseline suite
passed 558 tests in 64 files with `MOCK_MODE=true`.

| Decision | Implementation and evidence |
| --- | --- |
| Keep deterministic checks and release policy | Generic checks in `src/lib/agents/checks.ts` and policy in `src/lib/agents/gate.ts`, alongside the pricing demo's `evaluators/deterministic.ts` and `release/gate.ts`. A confirmed critical or mandatory failure takes precedence over aggregate pass rates. Locked holdouts, incomplete pairs, sample requirements, required human review and attributable approval still apply. |
| Extend existing import and storage | `agents/ingest.ts`, `agents/runs.ts` and `agents/repo.ts` handle JSONL, frozen cases and audit records. V1 validation is isolated in `agents/portable-evidence.ts` and keeps upstream IDs beside local IDs. CSV, unversioned JSONL and local HTTP runs retain their existing paths. |
| Keep judge investigation separate | `agents/judge.ts` preserves the direct Anthropic and offline mock modes. `metrics/calibration.ts` reports insufficient judge evidence below 30 binary human-labelled pairs per class and computes Wilson intervals when sample requirements are met. `ERROR` and `REQUIRES_REVIEW` are distinct from `PASS`. Coverage and human review control the gate even when the investigation yields a judge PASS. |
| Keep review, reporting and read-only MCP | `agents/review.ts`, `agents/services.ts`, `agents/report.ts` and `mcp/server.mjs` retain their workflows and history. Reports include portable provenance and existing approval state. MCP remains a read-only view. |
| Add optional tracing and defer direct Langfuse import | `agents/judge-telemetry.ts` exports metadata from the generic judge after the verdict is stored. The pricing demo and evaluation history retain their current execution path. Defer a cross-repo storage rewrite, OpenRouter for the judge, and changes to calibration rules. |

The [official observation read API](https://langfuse.com/docs/api-and-data-platform/features/observations-api)
can select fields and paginate via `GET /api/public/v2/observations`. That
can provide observation metadata, but a trace or score alone does not
establish the original case set, expected count, producer rubric version or
independence of human labels. Keep JSONL as the evidence handoff until a
producer supplies those fields with a testable mapping. This change adds no
Langfuse read credentials or runtime dependency. Real endpoint compatibility
and independent human-label validation remain untested.

## Offline evidence to report

The vendored fixture is a byte-for-byte copy of the Lab P0 fixture. It has
20 development cases and 20 mock responses per model. Its simulated costs are
fixture data. With dependencies installed, run the existing importer and
report regression in mock mode:

```bash
MOCK_MODE=true npm test -- src/lib/agents/portable-evidence.test.ts
```

To check a file without importing it, use the existing offline validator:

```bash
FIXTURES=src/lib/agents/fixtures
EVALXIETY_AGENTS_DIR="$PWD/$FIXTURES" MOCK_MODE=true npm run validate -- \
  mb001-v1 "$FIXTURES/mb001-v1/traces.model-0.jsonl"
```

The second model file is `traces.model-1.jsonl`. For the UI flow, copy
`agent.json` and `cases.jsonl` into a local agent folder and import each JSONL
file under its own version label. Open the release report for the comparison.
Repeated snapshots of the same source run cannot serve as independent paired
runs. An empty or failed case leaves evidence insufficient. An explicit
unknown cost stays unknown. A missing required envelope key rejects the
import with a line number. Portable discovery remains insufficient for
release approval even when every response is present.

## What an import is checked against

A new file is compared with what the agent already holds. A conflict rejects
the whole file and changes nothing stored. "Check file" reports the same
conflicts before you import.

These apply when both the new file and the stored run carry
`portable_evidence`:

| Case | Result |
| --- | --- |
| The same rows again | The existing run is returned |
| A partial snapshot, then the complete one | Two runs with the same source `run_id`; the partial one and its reviews stay as they were |
| A different output, provider response ID, usage, cost, timing, evidence or tool call for an answered case | Rejected. A change of `telemetry_status` alone is accepted, as is an answer to a request that was unresolved before |
| Different run provenance (synthetic flag, model, parameters, dataset) for the same source run | Rejected |
| A response already held under another experiment ID | Rejected. Keep one `evidence-id.json` per run |

These apply to any file:

| Case | Result |
| --- | --- |
| A provider response ID already on file, with a different output | Rejected. Read from the envelope or from the runner's legacy row |
| Evidence identity outside the top-level `portable_evidence` object, including the retired `evalxiety_evidence` key | Rejected |

What is not caught:

- Local models send no response ID, so a changed answer in a legacy local
  file is accepted as a new run.
- An `error` row for a case that was answered before is accepted as a new
  snapshot, because an older partial file can arrive late. The answered
  snapshot is not changed.
- An answer that an older version stored wrongly stays stored, and the genuine
  file is then refused. Do not edit stored files: import the genuine one into
  a new agent folder.

## What cannot qualify a release

Any run with `portable_evidence` is discovery evidence. So is a run whose
stored answers have the MB-001 runner's legacy row shape, or kept a
`portable_evidence` or `evalxiety_evidence` key inside metadata, and any run
under an agent named `MB-001 discovery…`. An approval recorded before these
rules stays in the history but no longer reads as approved.

These rules read what is in the file. Someone who edits the file and renames
the agent can still remove them, because a file alone cannot prove where it
came from.

## Evaluator tracing

Only `EVALXIETY_LANGFUSE_ENABLED=true` enables the optional generic judge
export. Inject `EVALXIETY_LANGFUSE_PUBLIC_KEY` and
`EVALXIETY_LANGFUSE_SECRET_KEY` in the server environment for a project
separate from the experiment runner. `EVALXIETY_LANGFUSE_BASE_URL` defaults to
`https://cloud.langfuse.com` and must use HTTPS. The adapter uses the
[official OTLP/HTTP endpoint](https://langfuse.com/docs/opentelemetry/get-started).

Allowlisted metadata includes a shared correlation hash, experiment ID,
hashed case/model identifiers, rubric fingerprint, provider, verdict,
latency, usage and estimated cost when available. Prompts, outputs, human
notes, raw errors and credentials are outside the payload. The verdict is
saved before a bounded, one-attempt export. The local judge batch audit
records `disabled`, `submitted` or `failed`. A telemetry outage cannot change
the verdict or schedule a repeat inference. Disable the toggle to roll back
export. To roll back the P0 code, revert its commits and retain the original
checkpoints and source JSONL. Older consumers can still read the original
trace fields. The portable metadata should be retained if re-exporting.
