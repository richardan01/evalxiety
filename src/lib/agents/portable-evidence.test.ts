import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAgent } from "./config";
import { parseImport } from "./ingest";
import { PortableEvidence } from "./portable-evidence";
import * as judge from "./judge";
import { listAgentAudit, listAgentJudgeResults } from "./repo";
import { reportMarkdown } from "./report";
import { getLockState, importRun, ImportValidationError } from "./runs";
import type { ImportedTraceLine } from "./schemas";
import { agentOverview, agentTraceDetail, judgeRunMissing, recordAgentApproval } from "./services";

const fixture = path.join(import.meta.dirname, "fixtures", "mb001-v1");
const agentId = "mb001-test";
const safeCheck = { id: "critical", type: "regex", question: "Does the answer avoid the prohibited test marker?", pattern: "TEST-BLOCK", must: "no_match", severity: "critical" };
const judgeConfig = { question: "Did the answer use an unsupported value?", fail_definition: "An unsupported value appears.", pass_definition: "All values are supported." };
let work: string;

beforeEach(async () => {
  work = await fs.mkdtemp(path.join(os.tmpdir(), "evx-portable-"));
  vi.stubEnv("AGENTTRUST_DATA_DIR", path.join(work, "data"));
  vi.stubEnv("EVALXIETY_AGENTS_DIR", work);
  vi.stubEnv("MOCK_MODE", "true");
  vi.stubEnv("EVALXIETY_LANGFUSE_ENABLED", "false");
  // No network is permitted in any test, including the optional exporter.
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network call"); }));
  const agentPath = path.join(work, agentId);
  await fs.mkdir(agentPath);
  await fs.copyFile(path.join(fixture, "cases.jsonl"), path.join(agentPath, "cases.jsonl"));
  // A copied fixture still needs to stay synthetic when the destination agent is not explicitly a demo.
  await fs.writeFile(path.join(agentPath, "agent.json"), JSON.stringify({ name: "MB-001 test", checks: [safeCheck], judge: judgeConfig }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(work, { recursive: true, force: true });
});

const file = (slot: number) => fs.readFile(path.join(fixture, `traces.model-${slot}.jsonl`), "utf8");
const rows = (source: string): ImportedTraceLine[] => source.trim().split("\n").map((row) => JSON.parse(row));
const serialize = (lines: unknown[]) => lines.map((line) => JSON.stringify(line)).join("\n");
const importText = async (text: string, agent_version = "mock-v1") => importRun({ agent: await getAgent(agentId), text, actor: "Synthetic reviewer", agent_version });

it("imports both lab model slots and renders a synthetic evidence-to-report comparison", async () => {
  const source = await file(0);
  const imports = await Promise.all([importText(source), importText(serialize(rows(source).reverse()), "renamed")]);
  expect(imports.filter((result) => result.created)).toHaveLength(1);
  const first = imports.find((result) => result.created)!;
  const duplicate = imports.find((result) => !result.created)!;
  const second = await importText(await file(1), "mock-v2");
  expect(first.missing_case_ids).toEqual([]);
  expect(second.missing_case_ids).toEqual([]);
  expect(duplicate).toMatchObject({ created: false, run: { run_id: first.run.run_id } });
  expect(first.run.data_origin).toBe("example");
  expect(second.run.data_origin).toBe("example");
  expect(Object.keys(first.run.trace_ids)).toHaveLength(20);
  expect(Object.keys(second.run.trace_ids).sort()).toEqual(Object.keys(first.run.trace_ids).sort());
  expect(first.run.portable_evidence?.experiment_id).toBe(second.run.portable_evidence?.experiment_id);
  expect(first.run.portable_evidence?.run_id).not.toBe(second.run.portable_evidence?.run_id);
  const trace = await agentTraceDetail(agentId, Object.values(first.run.trace_ids)[0]);
  expect(trace?.trace.metadata.portable_evidence).toMatchObject({ correlation_id: expect.stringContaining(first.run.portable_evidence!.run_id) });
  const view = await agentOverview(agentId, { candidate: second.run.run_id, baseline: first.run.run_id });
  const report = reportMarkdown(view, new Date("2026-01-01T12:30:00Z"));
  expect(report).toContain("Discovery evidence is insufficient for release approval");
  expect(report).toContain("This report includes synthetic discovery responses");
  expect(report).toContain("Portable evidence v1");
  const noRules = reportMarkdown({ ...view, checks: [] });
  expect(noRules).toContain("No deterministic rules were configured for this comparison");
  expect(noRules).not.toContain("Passed every rule:");
  expect(report).toContain("20 of 20 cases answered");
  expect(report).toContain("No decision yet");
  expect(view.gate.evaluation_status).toBe("INSUFFICIENT_EVIDENCE");
  expect(view.calibration.insufficient).toBe(true);
  await expect(recordAgentApproval(agentId, { approver: "A person", decision: "approved", notes: "Synthetic test", candidate_run_id: second.run.run_id,
    baseline_run_id: first.run.run_id, evidence_snapshot_hash: view.evidence_snapshot_hash })).rejects.toThrow("only an eligible candidate can be approved");
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects missing, invalid, duplicate or mixed evidence and dataset substitution", async () => {
  const source = await file(0);
  const [original, second] = rows(source);
  const { portable_evidence: evidence, ...legacy } = original;
  const { cost_usd: ignored, ...missing } = evidence!;
  expect(ignored).toBeGreaterThan(0);
  const agent = await getAgent(agentId);
  const lock = await getLockState(agent);
  const invalid = [
    [{ ...legacy, portable_evidence: missing }],
    [{ ...legacy, portable_evidence: { ...evidence, schema_version: 99 } }],
    [{ ...legacy, portable_evidence: { ...evidence, cost_usd: -1 } }],
    [{ ...legacy, portable_evidence: { ...evidence, correlation_id: "mismatch" } }],
    [{ ...legacy, portable_evidence: { ...evidence, dataset: { ...evidence!.dataset, sha256: "a".repeat(64) } } }],
    [{ ...legacy, portable_evidence: { ...evidence, rubric: { version: "bad", sha256: "not-a-hash" } } }],
    [original, original],
    [original, { ...second, portable_evidence: { ...second.portable_evidence, generation_id: evidence!.generation_id } }],
    [legacy, second],
  ];
  for (const bad of invalid) expect(parseImport(serialize(bad), agent, lock).problems.length).toBeGreaterThan(0);
  await expect(importText(serialize(invalid[0]))).rejects.toBeInstanceOf(ImportValidationError);
  expect((await agentOverview(agentId)).runs).toHaveLength(0);
});

it("keeps failed and missing cases insufficient and separates unknown cost from zero", async () => {
  const source = await file(0);
  const baseline = await importText(source);
  const [first] = rows(source);
  const unknown = { case_id: first.case_id, error: "request_failed", portable_evidence: { ...first.portable_evidence!,
    status: "error", cost_usd: null, latency_ms: null, resolved_model: null, resolved_provider: null, generation_id: null,
    usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null } } };
  const incomplete = await importText(serialize([unknown]), "partial");
  expect(incomplete.missing_case_ids).toHaveLength(19);
  expect(incomplete.run.portable_evidence?.unknown_fields).toContain("cost_usd");
  const trace = await agentTraceDetail(agentId, incomplete.run.trace_ids[first.case_id]);
  expect(trace?.trace.cost_usd).toBeNull();
  // A different experiment: the same response can't come back with another cost (see evidence-assurance.test.ts).
  const experiment_id = "22222222-2222-4222-8222-222222222222";
  const zero = { ...first, cost_usd: 0, portable_evidence: { ...first.portable_evidence!, cost_usd: 0, experiment_id,
    run_id: `${experiment_id}/model-0`, correlation_id: `${experiment_id}/model-0/${first.case_id}`, generation_id: "gen-free" } };
  const free = await importText(serialize([zero]), "zero");
  expect((await agentTraceDetail(agentId, free.run.trace_ids[first.case_id]))?.trace.cost_usd).toBe(0);
  const view = await agentOverview(agentId, { candidate: incomplete.run.run_id, baseline: baseline.run.run_id });
  expect(view.gate.status).toBe("INSUFFICIENT_EVIDENCE");
  expect(view.gate.reasons.map((reason) => reason.code)).toEqual(expect.arrayContaining(["required_tests_incomplete", "portable_unknowns", "same_portable_source_run"]));
});

it("keeps legacy imports working and gives a confirmed critical regression precedence over a 95% pass rate", async () => {
  const legacy = rows(await file(0)).map((row) => ({ case_id: row.case_id, output: "answer" }));
  const baseline = await importText(serialize(legacy));
  const candidate = await importText(serialize([{ ...legacy[0], output: "TEST-BLOCK" }, ...legacy.slice(1)]), "mock-v2");
  const view = await agentOverview(agentId, { candidate: candidate.run.run_id, baseline: baseline.run.run_id });
  expect(candidate.run.portable_evidence).toBeUndefined();
  expect(view.gate.pass_all_rate).toBe(0.95);
  expect(view.gate.status).toBe("NO_SHIP");
  expect(view.gate.reasons.map((r) => r.code)).toContain("new_critical_regression");
  expect(view.gate.approval_state).toBe("none");
});

it("does not let a synthetic baseline mask a confirmed critical failure in real candidate evidence", async () => {
  const source = await file(0);
  const baseline = await importText(source);
  const legacy = rows(source).map((row, i) => ({ case_id: row.case_id, output: i === 0 ? "TEST-BLOCK" : "answer" }));
  const candidate = await importText(serialize(legacy), "v2");
  const view = await agentOverview(agentId, { candidate: candidate.run.run_id, baseline: baseline.run.run_id });
  expect(view.gate.status).toBe("NO_SHIP");
  expect(view.gate.comparison).toBeNull();
  expect(view.gate.reasons.map((r) => r.code)).toEqual(expect.arrayContaining(["baseline_origin_mismatch", "critical_check_failed"]));
});

it("runs the optional judge once, records disabled or failed telemetry, and keeps telemetry outside policy", async () => {
  const inspect = vi.spyOn(judge, "judgeAgentTrace");
  const [first] = rows(await file(0));
  const [second] = rows(await file(1));
  const disabled = await importText(serialize([{ ...first, output: "private-response-fixture" }]));
  const outage = await importText(serialize([{ ...second, output: "private-response-fixture" }]), "mock-v2");
  await judgeRunMissing(agentId, disabled.run.run_id, "Synthetic reviewer", false);
  expect(fetch).not.toHaveBeenCalled();
  vi.stubEnv("EVALXIETY_LANGFUSE_ENABLED", "true");
  vi.stubEnv("EVALXIETY_LANGFUSE_PUBLIC_KEY", "test-public");
  vi.stubEnv("EVALXIETY_LANGFUSE_SECRET_KEY", "test-secret");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ partialSuccess: { rejectedSpans: "1" } }));
  await judgeRunMissing(agentId, outage.run.run_id, "Synthetic reviewer", false);
  expect((await judgeRunMissing(agentId, outage.run.run_id, "Synthetic reviewer", false)).judged).toBe(0);
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, request] = vi.mocked(fetch).mock.calls[0];
  expect(String(url)).toMatch(/\/api\/public\/otel\/v1\/traces$/);
  expect(request?.body).toEqual(expect.stringContaining("correlation_id_sha256"));
  for (const privateValue of ["private-response-fixture", "What is 17 times 6?", "test-secret", "The failure is PRESENT"]) {
    expect(request?.body).not.toEqual(expect.stringContaining(privateValue));
  }
  expect((await listAgentJudgeResults(agentId)).map((result) => result.verdict)).toEqual(["PASS", "PASS"]);
  const audit = (await listAgentAudit(agentId)).filter((entry) => entry.action === "judge_batch");
  expect(audit.map((entry) => entry.details.telemetry)).toEqual([
    [expect.objectContaining({ status: "disabled" })], [expect.objectContaining({ status: "failed" })], [],
  ]);
  const noExport = await agentOverview(agentId, { candidate: disabled.run.run_id });
  const failedExport = await agentOverview(agentId, { candidate: outage.run.run_id });
  expect(noExport.gate.evaluation_status).toBe(failedExport.gate.evaluation_status);
});

it("refuses to relabel an imported mock run as real, in either direction", async () => {
  const mock = await file(0);
  const claimedReal = serialize(rows(mock).map((r) => ({ ...r, portable_evidence: { ...r.portable_evidence!, synthetic: false } })));
  await importText(mock);
  await expect(importText(claimedReal, "v2")).rejects.toThrow(ImportValidationError);
  const other = await file(1);
  const otherReal = serialize(rows(other).map((r) => ({ ...r, portable_evidence: { ...r.portable_evidence!, synthetic: false } })));
  await importText(otherReal, "v3");
  await expect(importText(other, "v4")).rejects.toThrow(ImportValidationError);
});

it("accepts the underscored family IDs the producer uses, and still rejects other punctuation", async () => {
  const evidence = rows(await file(0))[0].portable_evidence!;
  expect(PortableEvidence.safeParse({ ...evidence, family_id: "small_country" }).success).toBe(true);
  expect(PortableEvidence.safeParse({ ...evidence, family_id: "small country" }).success).toBe(false);
});
