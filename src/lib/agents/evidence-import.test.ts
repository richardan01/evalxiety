import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConfig, type AgentRun, type AgentTrace, type LoadedAgent } from "./schemas";
import { hashAgentCases } from "./ingest";
import { importRun } from "./runs";
import * as repo from "./repo";

// No filesystem writes, HTTP calls, judge or provider access: only the repository boundary is mocked.
vi.mock("./repo", () => ({
  agentAudit: vi.fn(), freezeVersion: vi.fn(), getAgentHeldout: vi.fn(),
  getAgentTrace: vi.fn(), listAgentRuns: vi.fn(), listFrozenVersions: vi.fn(),
  saveAgentRun: vi.fn(), saveAgentTrace: vi.fn(), updateAgentRun: vi.fn(),
}));

const cases = Array.from({ length: 20 }, (_, i) => ({ case_id: "case-" + i, input: "question-" + i, split: "dev" as const }));
const agent: LoadedAgent = { agent_id: "mb001", dir: "", config: AgentConfig.parse({name: "MB-001 discovery"}), cases };
const runs: AgentRun[] = [];
const traces = new Map<string, AgentTrace>();
const external = "mb001-11111111-1111-4111-8111-111111111111-model-0";
function rows(n: number) {
  return cases.slice(0,n).map(c => ({ case_id: c.case_id, output: "mock answer", metadata: { evalxiety_evidence: {
    version: "mb001-evidence-v1", evidence_stage: "discovery", execution_origin: "mock", external_run_id: external,
    source_trace_id: external + ":" + c.case_id, manifest_hash: "a".repeat(64),
  } } }));
}
const jsonl = (r: unknown[]) => r.map(x => JSON.stringify(x)).join("\n");
const request = (text: string, agent_version = "model-a") => ({ agent, text, agent_version, actor: "offline test" });

beforeEach(() => {
  runs.length = 0;
  traces.clear();
  vi.clearAllMocks();
  vi.mocked(repo.listFrozenVersions).mockResolvedValue([{ version: 1, content_hash: hashAgentCases(cases), case_ids: cases.map(c => c.case_id), created_at: "2027-01-01T00:00:00Z", created_by: "offline test", note: "", heldout_cases: [] }]);
  vi.mocked(repo.getAgentHeldout).mockResolvedValue({ revealed: false, revealed_at: null, revealed_by: null, reason: null, revealed_cases: [] });
  vi.mocked(repo.listAgentRuns).mockImplementation(async () => [...runs]);
  vi.mocked(repo.saveAgentRun).mockImplementation(async run => { runs.push(run); });
  vi.mocked(repo.saveAgentTrace).mockImplementation(async trace => { traces.set(trace.trace_id, trace); });
  vi.mocked(repo.getAgentTrace).mockImplementation(async (_agentId, traceId) => traces.get(traceId) ?? null);
  vi.mocked(repo.agentAudit).mockResolvedValue(undefined);
});

describe("immutable external discovery snapshots", () => {
  it("deduplicates an identical import and preserves the partial snapshot when completed", async () => {
    const partial = await importRun(request(jsonl(rows(17))));
    const duplicate = await importRun(request(jsonl(rows(17))));
    expect(duplicate.created).toBe(false);
    expect(duplicate.run.run_id).toBe(partial.run.run_id);
    const complete = await importRun(request(jsonl(rows(20))));
    expect(complete.created).toBe(true);
    expect(complete.run.run_id).not.toBe(partial.run.run_id);
    expect(runs).toHaveLength(2);
    expect(partial.missing_case_ids).toHaveLength(3);
    expect(complete.missing_case_ids).toEqual([]);
    expect(partial.run.external_run_id).toBe(complete.run.external_run_id);
    expect(complete.run).toMatchObject({ evidence_stage: "discovery", execution_origin: "mock", data_origin: "example" });
    expect(Object.keys(partial.run.trace_ids)).toHaveLength(17);
    expect(Object.keys(complete.run.trace_ids)).toHaveLength(20);
    expect(traces.get(partial.run.trace_ids[cases[0].case_id])?.metadata.evalxiety_evidence).toEqual(
      traces.get(complete.run.trace_ids[cases[0].case_id])?.metadata.evalxiety_evidence);
  });

  it("rejects a different label or changed overlap on an existing identity before saving traces", async () => {
    await importRun(request(jsonl(rows(17))));
    await expect(importRun(request(jsonl(rows(20)), "different"))).rejects.toThrow("nothing was imported");
    const changed = rows(20);
    changed[0].output = "changed output";
    await expect(importRun(request(jsonl(changed)))).rejects.toThrow("nothing was imported");
    expect(runs).toHaveLength(1);
    expect(traces.size).toBe(17);
  });
});
