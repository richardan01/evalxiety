/**
 * A portable import has to agree with what this agent already holds. Stored snapshots are never rewritten, so a
 * conflict rejects the whole new file and leaves earlier runs, traces and reviews as they were.
 */
import { sha256 } from "../storage/store";
import type { ImportProblem, ParsedImport } from "./ingest";
import { PortableEvidence, type PortableRunEvidence } from "./portable-evidence";
import { getAgentTrace } from "./repo";
import type { AgentRun } from "./schemas";

/** One provider response. Local models send no ID, so the recorded completion stands in for it. */
const responseKey = (caseId: string, e: PortableEvidence) =>
  e.generation_id !== null ? JSON.stringify([e.resolved_provider, e.generation_id]) : JSON.stringify([e.requested_model, caseId, e.completed_at]);

/** What was answered and measured. Telemetry status is left out: it describes the tracing, not the response. */
function answerHash(output: unknown, evidence: unknown, tool_calls: unknown, envelope: PortableEvidence): string {
  return sha256({ output, evidence, tool_calls, envelope: { ...envelope, telemetry_status: null } });
}

const runIdentity = (run: PortableRunEvidence) => sha256({ ...run, unknown_fields: [] });

export async function lineageProblems(
  agentId: string,
  source: PortableRunEvidence,
  lines: ParsedImport["lines"],
  previousRuns: AgentRun[],
): Promise<ImportProblem[]> {
  const prior = previousRuns.filter((r) => r.portable_evidence);
  if (prior.some((r) => r.portable_evidence!.run_id === source.run_id && runIdentity(r.portable_evidence!) !== runIdentity(source))) {
    return [{ line: 0, message: "This source run was already imported with different provenance (synthetic flag, model, parameters or dataset)." }];
  }

  const answered = lines.filter(({ value }) => value.portable_evidence?.status === "ok");
  const byCase = new Map(answered.map((l) => [l.value.case_id, l]));
  const byResponse = new Map(answered.map((l) => [responseKey(l.value.case_id, l.value.portable_evidence!), l.line]));
  const problems = new Map<number, string>();

  for (const run of prior) {
    const sameSource = run.portable_evidence!.run_id === source.run_id;
    for (const [caseId, traceId] of Object.entries(run.trace_ids)) {
      const trace = await getAgentTrace(agentId, traceId);
      const stored = PortableEvidence.safeParse(trace?.metadata.portable_evidence);
      const incoming = byCase.get(caseId);
      if (!trace || !stored.success) {
        if (sameSource && incoming) problems.set(incoming.line, `The stored copy of "${caseId}" is missing or unreadable, so this answer can't be checked against it.`);
        continue;
      }
      if (stored.data.status !== "ok") continue;
      if (!sameSource) {
        const line = byResponse.get(responseKey(caseId, stored.data));
        if (line !== undefined) {
          problems.set(
            line,
            `This response was already imported under experiment ${stored.data.experiment_id}. One response can't belong to two experiments: export again with the original evidence-id.json.`,
          );
        }
      } else if (incoming) {
        const v = incoming.value;
        const now = answerHash(v.output ?? null, v.evidence ?? [], v.tool_calls ?? [], v.portable_evidence!);
        if (now !== answerHash(trace.output ?? null, trace.evidence, trace.tool_calls, stored.data)) {
          problems.set(incoming.line, `"${caseId}" differs from the answer already imported for this source run.`);
        }
      }
    }
  }
  return [...problems].sort(([a], [b]) => a - b).map(([line, message]) => ({ line, message }));
}
