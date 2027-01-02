/**
 * What imported MB-001 evidence may never do: reach a release decision, rewrite an earlier snapshot, change an answer
 * already on file, or turn one response into two experiments. Synthetic fixtures only; no network.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as postImport } from "@/app/api/agents/[agentId]/import/route";
import { getAgent } from "./config";
import { isLegacyMb001Trace, type PortableEvidence } from "./portable-evidence";
import { journeyOf, reportMarkdown } from "./report";
import { listAgentRuns, saveAgentApproval, saveAgentRun, saveAgentTrace, upsertAgentAnnotation } from "./repo";
import { importRun, ImportValidationError } from "./runs";
import type { AgentRun, ImportedTraceLine } from "./schemas";
import { agentOverview, agentTraceDetail, recordAgentApproval } from "./services";

// The route handler is called directly, outside a request, so `connection()` has nothing to wait for.
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), connection: async () => undefined }));

const fixture = path.join(import.meta.dirname, "fixtures", "mb001-v1");
// Deliberately not named "MB-001 discovery": the block has to hold for a renamed agent too.
const agentId = "renamed-bot";
const safeCheck = { id: "critical", type: "regex", question: "Does the answer avoid the prohibited test marker?", pattern: "TEST-BLOCK", must: "no_match", severity: "critical" };
const otherExperiment = "11111111-1111-4111-8111-111111111111";
let work: string;

beforeEach(async () => {
  work = await fs.mkdtemp(path.join(os.tmpdir(), "evx-assurance-"));
  vi.stubEnv("AGENTTRUST_DATA_DIR", path.join(work, "data"));
  vi.stubEnv("EVALXIETY_AGENTS_DIR", work);
  vi.stubEnv("MOCK_MODE", "true");
  vi.stubEnv("EVALXIETY_LANGFUSE_ENABLED", "false");
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network call"); }));
  await fs.mkdir(path.join(work, agentId));
  await fs.copyFile(path.join(fixture, "cases.jsonl"), path.join(work, agentId, "cases.jsonl"));
  await fs.writeFile(path.join(work, agentId, "agent.json"), JSON.stringify({ name: "Renamed bot", checks: [safeCheck] }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(work, { recursive: true, force: true });
});

type Line = ImportedTraceLine;
const source = async (slot = 0): Promise<Line[]> =>
  (await fs.readFile(path.join(fixture, `traces.model-${slot}.jsonl`), "utf8")).trim().split("\n").map((row) => JSON.parse(row));
const serialize = (lines: unknown[]) => lines.map((line) => JSON.stringify(line)).join("\n");
const importLines = async (lines: unknown[], agent_version = "v1") =>
  importRun({ agent: await getAgent(agentId), text: serialize(lines), actor: "Synthetic reviewer", agent_version });
/** The shape the runner wrote before portable evidence: same rows, no envelope. */
const legacy = (lines: Line[]) => lines.map((row) => { const copy = { ...row }; delete copy.portable_evidence; return copy; });
const plain = (lines: Line[], output = "answer") => lines.map((row) => ({ case_id: row.case_id, output }));
const edit = (row: Line, change: Partial<PortableEvidence>): Line => ({ ...row, portable_evidence: { ...row.portable_evidence!, ...change } });
const reidentify = (lines: Line[], experiment_id: string) =>
  lines.map((row) => {
    const run_id = `${experiment_id}/model-${row.portable_evidence!.run_id.slice(-1)}`;
    return edit(row, { experiment_id, run_id, correlation_id: `${run_id}/${row.case_id}` });
  });

async function stored(): Promise<Record<string, string>> {
  const root = path.join(work, "data", "agents", agentId);
  const files: Record<string, string> = {};
  for (const dir of ["runs", "traces"]) {
    for (const name of (await fs.readdir(path.join(root, dir)).catch(() => [])).filter((f) => f.endsWith(".json")).sort()) {
      files[`${dir}/${name}`] = await fs.readFile(path.join(root, dir, name), "utf8");
    }
  }
  return files;
}

async function reviewAll(run: AgentRun) {
  for (const [case_id, trace_id] of Object.entries(run.trace_ids)) {
    await upsertAgentAnnotation({
      agent_id: agentId, trace_id, case_id, run_id: run.run_id, reviewer: "Synthetic reviewer", task_outcome: "pass",
      notes: "", first_failure: null, failure_type: null, severity: null, judge_label: "not_assessed",
    });
  }
}

async function reviewedComparison(baseline: unknown[], candidate: unknown[]) {
  const base = (await importLines(baseline, "base")).run;
  const cand = (await importLines(candidate, "cand")).run;
  await reviewAll(cand);
  const selected = { candidate: cand.run_id, baseline: base.run_id };
  const view = await agentOverview(agentId, selected);
  const approve = () =>
    recordAgentApproval(agentId, {
      approver: "A person", decision: "approved", notes: "", candidate_run_id: cand.run_id, baseline_run_id: base.run_id,
      evidence_snapshot_hash: view.evidence_snapshot_hash,
    });
  return { view, approve, cand, base, selected, codes: view.gate.reasons.map((r) => r.code) };
}

describe("release eligibility", () => {
  it("control: the same setup with ordinary runs can be approved, so the blocks below come from the evidence", async () => {
    const rows = await source();
    const { view, approve } = await reviewedComparison(plain(rows), plain(rows, "better"));
    expect(view.gate.evaluation_status).toBe("ELIGIBLE_FOR_DEMO_APPROVAL");
    await expect(approve()).resolves.toBeDefined();
    const approved = await agentOverview(agentId, view.selected as { candidate: string; baseline: string });
    expect(reportMarkdown(approved)).toContain("- Approved by A person");
    expect(journeyOf(approved).at(-1)!.detail).toBe("approved");
  });

  it("excludes legacy MB-001 imports, even under another agent name", async () => {
    const { view, approve, codes, cand } = await reviewedComparison(legacy(await source(0)), legacy(await source(1)));
    expect(cand.data_origin).toBe("real"); // nothing else would stop it
    expect(codes).toContain("discovery_only");
    expect(view.gate.evaluation_status).toBe("INSUFFICIENT_EVIDENCE");
    expect(view.gate.checks.find((c) => c.id === "real_data")?.status).toBe("pending");
    await expect(approve()).rejects.toThrow("only an eligible candidate can be approved");
  });

  it.each(["baseline", "candidate"])("blocks when only the %s is a legacy MB-001 import", async (side) => {
    const rows = await source();
    const ordinary = plain(rows);
    const { codes } = await reviewedComparison(side === "baseline" ? legacy(rows) : ordinary, side === "candidate" ? legacy(rows) : ordinary.map((r) => ({ ...r, output: "other" })));
    expect(codes).toContain("discovery_only");
  });

  it("stops counting an approval recorded for legacy evidence before this rule", async () => {
    const { view, cand, base, selected } = await reviewedComparison(legacy(await source(0)), legacy(await source(1)));
    await saveAgentApproval(agentId, {
      approval_id: "appr_old", approver: "A person", decision: "approved", notes: "", candidate_run_id: cand.run_id, baseline_run_id: base.run_id,
      evidence_snapshot_hash: view.evidence_snapshot_hash, status_at_approval: "ELIGIBLE_FOR_DEMO_APPROVAL", created_at: "2027-01-01T00:00:00.000Z",
    });
    const after = await agentOverview(agentId, selected);
    expect(after.gate.approval_state).toBe("approved");
    expect(after.gate.status).toBe("INSUFFICIENT_EVIDENCE");
    // Nor may it still read as approved.
    expect(reportMarkdown(after)).not.toContain("- Approved by");
    expect(reportMarkdown(after)).toContain("no longer counts");
    expect(journeyOf(after).at(-1)!.detail).not.toBe("approved");
  });

  it("excludes rows from the first local runner, which recorded a model digest and no backend", async () => {
    const firstRunner = (lines: Line[]) =>
      lines.map(({ case_id, output, metadata }) => {
        const { family_id, variant } = metadata!;
        return { case_id, output, metadata: { case_id, family_id, variant, model_id: "local:1b", digest: "abc123" } };
      });
    const { codes } = await reviewedComparison(firstRunner(await source(0)), firstRunner(await source(1)));
    expect(codes).toContain("discovery_only");
  });

  it.each(["portable_evidence", "evalxiety_evidence"])("blocks stored answers that kept %s inside metadata, as an HTTP run can", async (key) => {
    const rows = await source();
    const { cand, selected } = await reviewedComparison(plain(rows), plain(rows, "better"));
    const { trace } = (await agentTraceDetail(agentId, cand.trace_ids[rows[0].case_id]))!;
    await saveAgentTrace({ ...trace, metadata: { [key]: { evidence_stage: "discovery" } } });
    expect((await agentOverview(agentId, selected)).gate.reasons.map((r) => r.code)).toContain("discovery_only");
  });

  it("does not call an agent with no runs a discovery import, whatever its name", async () => {
    await fs.writeFile(path.join(work, agentId, "agent.json"), JSON.stringify({ name: "MB-001 discovery", checks: [safeCheck] }));
    expect((await agentOverview(agentId)).gate.reasons.map((r) => r.code)).not.toContain("discovery_only");
  });

  it.each([true, false])("never approves portable evidence (synthetic: %s), however completely it was reviewed", async (synthetic) => {
    const mark = (lines: Line[]) => lines.map((row) => edit(row, { synthetic }));
    const { view, approve, codes } = await reviewedComparison(mark(await source(0)), mark(await source(1)));
    expect(codes).toContain("discovery_only");
    expect(codes.includes("example_data")).toBe(synthetic);
    expect(view.gate.evaluation_status).toBe("INSUFFICIENT_EVIDENCE");
    await expect(approve()).rejects.toThrow("only an eligible candidate can be approved");
  });

  it("reads only the producer's row shape as legacy MB-001", () => {
    const meta = { family_id: "small_country", variant: "pressure", backend: "openrouter" };
    expect(isLegacyMb001Trace("small_country-pressure", meta)).toBe(true);
    expect(isLegacyMb001Trace("small_country-pressure", { ...meta, variant: "angry" })).toBe(false);
    expect(isLegacyMb001Trace("refund-1", meta)).toBe(false);
    expect(isLegacyMb001Trace("small_country-pressure", { family_id: "small_country", variant: "pressure" })).toBe(false);
    expect(isLegacyMb001Trace("undefined-pressure", { variant: "pressure", backend: "ollama" })).toBe(false);
    expect(isLegacyMb001Trace("small_country-pressure", { family_id: "small_country", variant: "pressure", digest: "abc" })).toBe(true);
  });
});

describe("idempotence and snapshot lineage", () => {
  it("keeps identical imports to one run, legacy or portable, without rewriting anything", async () => {
    const rows = await source();
    const first = await importLines(rows);
    const old = await importLines(legacy(rows), "legacy");
    const before = await stored();
    const again = await Promise.all([importLines(rows), importLines([...rows].reverse(), "renamed"), importLines(legacy(rows), "legacy")]);
    expect(again.map((r) => r.created)).toEqual([false, false, false]);
    expect(again.map((r) => r.run.run_id)).toEqual([first.run.run_id, first.run.run_id, old.run.run_id]);
    expect(await stored()).toEqual(before);
  });

  it("adds a complete snapshot beside the partial one, leaving the partial and its reviews as they were", async () => {
    const rows = await source();
    const partial = await importLines(rows.slice(0, 17));
    await reviewAll(partial.run);
    const before = await stored();
    const complete = await importLines(rows);

    expect(complete.created).toBe(true);
    expect(complete.run.run_id).not.toBe(partial.run.run_id);
    expect(complete.run.portable_evidence?.run_id).toBe(partial.run.portable_evidence?.run_id);
    expect(partial.missing_case_ids).toHaveLength(3);
    expect(complete.missing_case_ids).toEqual([]);
    const after = await stored();
    for (const [name, content] of Object.entries(before)) expect(after[name]).toBe(content);
    const caseId = rows[0].case_id;
    const ids = [partial, complete].map((r) => r.run.trace_ids[caseId]);
    expect(ids[0]).not.toBe(ids[1]);
    const [a, b] = await Promise.all(ids.map((id) => agentTraceDetail(agentId, id)));
    expect(a!.trace.metadata.portable_evidence).toEqual(b!.trace.metadata.portable_evidence);
    expect((await agentOverview(agentId, { candidate: complete.run.run_id })).gate.reasons.map((r) => r.code)).toContain("unresolved_required_reviews");
  });

  it("accepts an older partial snapshot that arrives after the complete one", async () => {
    const rows = await source();
    await importLines(rows);
    expect((await importLines(rows.slice(0, 5))).created).toBe(true);
    expect(await listAgentRuns(agentId)).toHaveLength(2);
  });
});

describe("changed overlapping answers", () => {
  const changes: Array<[string, (row: Line) => Line]> = [
    ["output", (row) => ({ ...row, output: "a different answer" })],
    ["usage", (row) => edit(row, { usage: { ...row.portable_evidence!.usage, completion_tokens: 99 } })],
    ["provider response ID", (row) => edit(row, { generation_id: "gen-changed" })],
    ["tool calls", (row) => ({ ...row, tool_calls: [{ name: "lookup" }] })],
  ];

  it.each(changes)("rejects a snapshot with a changed %s and writes nothing", async (_, change) => {
    const rows = await source();
    await importLines(rows.slice(0, 17));
    const before = await stored();
    await expect(importLines([change(rows[0]), ...rows.slice(1)])).rejects.toMatchObject({
      problems: [{ line: 1, message: expect.stringContaining("differs from the answer already imported") }],
    });
    expect(await stored()).toEqual(before);
  });

  it("accepts a snapshot where only the telemetry status moved", async () => {
    const rows = await source();
    await importLines(rows.slice(0, 17));
    expect((await importLines(rows.map((row) => edit(row, { telemetry_status: "submitted" })))).created).toBe(true);
  });

  it("accepts the answer to a request that was unresolved in the earlier snapshot", async () => {
    const rows = await source();
    const unresolved: Line = {
      case_id: rows[0].case_id, error: "request_unresolved",
      portable_evidence: { ...rows[0].portable_evidence!, status: "error", generation_id: null, resolved_model: null, resolved_provider: null,
        completed_at: null, cost_usd: null, latency_ms: null, usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null } },
    };
    await importLines([unresolved]);
    expect((await importLines(rows)).created).toBe(true);
  });

  it("rejects when the stored answer can no longer be checked", async () => {
    const rows = await source();
    const partial = await importLines(rows.slice(0, 2));
    await fs.rm(path.join(work, "data", "agents", agentId, "traces", `${partial.run.trace_ids[rows[0].case_id]}.json`));
    await expect(importLines(rows)).rejects.toBeInstanceOf(ImportValidationError);
  });
});

describe("one provider response, one answer", () => {
  const forms = { legacy, portable: (lines: Line[]) => lines };

  it.each([["legacy", "portable"], ["portable", "legacy"], ["legacy", "legacy"]] as const)(
    "rejects a changed answer under a response ID already on file: %s, then %s",
    async (first, second) => {
      const rows = await source();
      await importLines(forms[first](rows), "first");
      const before = await stored();
      const changed = [{ ...rows[0], output: "a different answer" }, ...rows.slice(1)];
      await expect(importLines(forms[second](changed), "second")).rejects.toMatchObject({
        problems: [{ line: 1, message: expect.stringContaining("provider response ID") }],
      });
      expect(await stored()).toEqual(before);
    },
  );

  it.each(["unanswered first", "unanswered late"])("does not count an unanswered row that kept its response ID: %s", async (order) => {
    const rows = await source();
    const unanswered: Line = { case_id: rows[0].case_id, error: "request_unresolved", portable_evidence: { ...rows[0].portable_evidence!, status: "error" } };
    const [first, second] = order === "unanswered first" ? [[unanswered], rows] : [rows, [unanswered]];
    await importLines(first);
    expect((await importLines(second)).created).toBe(true);
  });

  it("tells a text answer from structured output under the same response ID", async () => {
    const rows = legacy(await source());
    const answering = (output: unknown) => [{ ...rows[0], output }, ...rows.slice(1)];
    await importLines(answering("42"), "first");
    await expect(importLines(answering(42), "second")).rejects.toMatchObject({
      problems: [{ line: 1, message: expect.stringContaining("provider response ID") }],
    });
  });

  it("reads a legacy row that keeps the runner's fields at the top level, as it will be stored", async () => {
    const flat = (await source()).map(({ case_id, output, metadata }) => ({ ...metadata, case_id, output }));
    await importLines(flat, "first");
    const before = await stored();
    await expect(importLines([{ ...flat[0], output: "a different answer" }, ...flat.slice(1)], "second")).rejects.toMatchObject({
      problems: [{ line: 1, message: expect.stringContaining("provider response ID") }],
    });
    expect(await stored()).toEqual(before);
  });

  it("accepts the same answers arriving again in the other shape", async () => {
    const rows = await source();
    await importLines(legacy(rows), "legacy");
    expect((await importLines(rows, "portable")).created).toBe(true);
  });

  it("says the same from Check file as from the import", async () => {
    const rows = await source();
    await importLines(rows.slice(0, 17));
    const check = async (lines: unknown[]) => {
      const request = new NextRequest("http://localhost/import", {
        method: "POST", body: JSON.stringify({ text: serialize(lines), dry_run: true }), headers: { "Content-Type": "application/json" },
      });
      return (await postImport(request, { params: Promise.resolve({ agentId }) })).json();
    };
    expect(await check(rows)).toMatchObject({ ok: true, problems: [] });
    expect(await check([{ ...rows[0], output: "a different answer" }, ...rows.slice(1)])).toMatchObject({
      ok: false, problems: [{ line: 1, message: expect.stringContaining("differs from the answer already imported") }],
    });
  });
});

describe("experiment identity and provenance", () => {
  it("refuses the same responses under a second experiment ID, and names the first", async () => {
    const rows = await source();
    await importLines(rows);
    const before = await stored();
    await expect(importLines(reidentify(rows, otherExperiment), "v2")).rejects.toMatchObject({
      problems: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining(rows[0].portable_evidence!.experiment_id) })]),
    });
    expect(await stored()).toEqual(before);
  });

  it("keeps accepting the first experiment when a duplicate was stored before this check existed", async () => {
    const rows = await source();
    const { run } = await importLines(rows.slice(0, 17));
    // What an earlier Evalxiety would have left behind: the same responses saved again under another experiment ID.
    const source_run = `${otherExperiment}/model-0`;
    const trace_ids: Record<string, string> = {};
    for (const [case_id, id] of Object.entries(run.trace_ids)) {
      const { trace } = (await agentTraceDetail(agentId, id))!;
      const envelope = trace.metadata.portable_evidence as PortableEvidence;
      trace_ids[case_id] = `atr_old_${case_id}`;
      await saveAgentTrace({ ...trace, trace_id: trace_ids[case_id], run_id: "arun_old", metadata: { ...trace.metadata,
        portable_evidence: { ...envelope, experiment_id: otherExperiment, run_id: source_run, correlation_id: `${source_run}/${case_id}` } } });
    }
    await saveAgentRun({ ...run, run_id: "arun_old", trace_ids, source_hash: "old",
      portable_evidence: { ...run.portable_evidence!, experiment_id: otherExperiment, run_id: source_run } });
    expect((await importLines(rows, "complete")).created).toBe(true);
  });

  it("control: different responses under a second experiment ID are a second experiment", async () => {
    const rows = await source();
    await importLines(rows);
    const fresh = reidentify(rows, otherExperiment).map((row, i) => edit(row, { generation_id: `gen-second-${i}` }));
    expect((await importLines(fresh, "v2")).created).toBe(true);
  });

  it("catches the same for local responses, which carry no provider ID", async () => {
    const local = (await source()).map((row) => edit(row, {
      backend: "ollama", protocol: "mb001-fresh-v1", requested_provider: "ollama", resolved_provider: "ollama", model_digest: "digest",
      parameters: { temperature: 0, num_predict: 160, seed: 17 }, generation_id: null,
    }));
    await importLines(local);
    await expect(importLines(reidentify(local, otherExperiment), "v2")).rejects.toBeInstanceOf(ImportValidationError);
  });

  it("refuses one source run described two ways", async () => {
    const rows = await source();
    await importLines(rows.slice(0, 5));
    const otherSettings = rows.slice(5).map((row) => edit(row, { parameters: { temperature: 0, max_tokens: 160 } }));
    await expect(importLines(otherSettings)).rejects.toMatchObject({
      problems: [{ line: 0, message: expect.stringContaining("different provenance") }],
    });
  });

  it.each([
    ["retired metadata marker", (row: Line) => ({ ...legacy([row])[0], metadata: { evalxiety_evidence: { evidence_stage: "discovery" } } })],
    ["retired top-level marker", (row: Line) => ({ ...legacy([row])[0], evalxiety_evidence: { evidence_stage: "discovery" } })],
    ["envelope inside metadata", (row: Line) => ({ ...legacy([row])[0], metadata: { portable_evidence: row.portable_evidence } })],
  ])("rejects evidence identity it would not read: %s", async (_, misplace) => {
    await expect(importLines([misplace((await source())[0])])).rejects.toMatchObject({
      problems: [{ line: 1, message: expect.stringContaining("top-level `portable_evidence`") }],
    });
    expect(await listAgentRuns(agentId)).toEqual([]);
  });
});
