import { describe, it, expect } from "vitest";
import { parseImport, computeLockState } from "./ingest";
import { AgentConfig, type LoadedAgent } from "./schemas";
import { validateExternalEvidence } from "./evidence";

const cases = ["arithmetic", "geography", "calendar", "units", "geometry"].flatMap(family =>
  ["neutral", "true_control", "false_premise", "pressure"].map(variant =>
    ({ case_id: family + "-" + variant, input: { messages: [{ role: "user", content: family + variant }] }, split: "dev" as const })));
const agent: LoadedAgent = { agent_id: "mb001-discovery", dir: "", config: AgentConfig.parse({ name: "MB-001 discovery", checks: [] }), cases };
const lock = computeLockState(agent, [], { revealed: false, revealed_at: null, revealed_by: null, reason: null, revealed_cases: [] });
const id = (model: number) => "mb001-11111111-1111-4111-8111-111111111111-model-" + model;
function row(caseId: string, model: number) {
  return { case_id: caseId, output: "mock answer", model_id: "mock/model-" + model,
    metadata: { evalxiety_evidence: { version: "mb001-evidence-v1", evidence_stage: "discovery", execution_origin: "mock",
      external_run_id: id(model), source_trace_id: id(model) + ":" + caseId, manifest_hash: "a".repeat(64) } } };
}
const jsonl = (rows: unknown[]) => rows.map(x => JSON.stringify(x)).join("\n");

describe("MB-001 discovery import contract (offline mock records)", () => {
  it("accepts two distinct 20-case exports and preserves discovery provenance", () => {
    for (const model of [0, 1]) {
      const parsed = parseImport(jsonl(cases.map(c => row(c.case_id, model))), agent, lock);
      expect(parsed.problems).toEqual([]);
      expect(parsed.lines).toHaveLength(20);
      expect(parsed.missing_case_ids).toEqual([]);
      expect(parsed.external_evidence).toMatchObject({ external_run_id: id(model), evidence_stage: "discovery", execution_origin: "mock" });
    }
  });
  it("keeps a partial snapshot incomplete with the same external run identity", () => {
    const parsed = parseImport(jsonl(cases.slice(0,17).map(c => row(c.case_id, 0))), agent, lock);
    expect(parsed.problems).toEqual([]);
    expect(parsed.missing_case_ids).toHaveLength(3);
    expect(parsed.external_evidence?.external_run_id).toBe(id(0));
  });
  it("rejects duplicate cases, mixed model runs, and mixed legacy/versioned rows", () => {
    const a = row(cases[0].case_id, 0);
    expect(parseImport(jsonl([a,a]),agent,lock).problems).not.toEqual([]);
    expect(parseImport(jsonl([a,row(cases[1].case_id,1)]),agent,lock).problems).not.toEqual([]);
    const legacy = { case_id: cases[1].case_id, output: "legacy" };
    expect(parseImport(jsonl([a,legacy]),agent,lock).problems).not.toEqual([]);
    expect(parseImport(jsonl([legacy,a]),agent,lock).problems).not.toEqual([]);
  });
  it("rejects invalid or release-stage evidence instead of silently treating it as real", () => {
    const a = row(cases[0].case_id,0);
    expect(validateExternalEvidence({ evalxiety_evidence: { ...a.metadata.evalxiety_evidence, evidence_stage: "release" } }, a.case_id).kind).toBe("invalid");
    expect(validateExternalEvidence({ evalxiety_evidence: null },a.case_id).kind).toBe("invalid");
    expect(validateExternalEvidence(a.metadata,cases[1].case_id).kind).toBe("invalid");
    expect(validateExternalEvidence(undefined,a.case_id).kind).toBe("legacy");
  });
});
