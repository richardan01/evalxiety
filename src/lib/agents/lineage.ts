/**
 * An MB-001 import has to agree with what this agent already holds. Stored snapshots are never rewritten, so a
 * conflict rejects the whole new file and leaves earlier runs, traces and reviews as they were.
 */
import { sha256 } from "../storage/store";
import { lineMetadata, type ImportProblem, type ParsedImport } from "./ingest";
import { isLegacyMb001Trace, PortableEvidence, type PortableRunEvidence } from "./portable-evidence";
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

/** Wrapped, because a bare string is hashed as it is and would match the JSON value it spells. */
const outputHash = (output: unknown) => sha256({ output: output ?? null });

/** The provider's ID for an answer, from the envelope or from the runner's legacy row. Local models send none. */
function providerResponseId(caseId: string, envelope: PortableEvidence | undefined, metadata: Record<string, unknown>): string | null {
  const source = envelope
    ? { provider: envelope.resolved_provider, generation_id: envelope.generation_id }
    : isLegacyMb001Trace(caseId, metadata) ? { provider: metadata.provider, generation_id: metadata.generation_id } : null;
  return typeof source?.generation_id === "string" ? JSON.stringify([source.provider, source.generation_id]) : null;
}

export async function lineageProblems(
  agentId: string,
  /** Absent for a file without portable evidence: only its provider response IDs can be checked. */
  source: PortableRunEvidence | undefined,
  lines: ParsedImport["lines"],
  previousRuns: AgentRun[],
): Promise<ImportProblem[]> {
  if (source && previousRuns.some((r) => r.portable_evidence?.run_id === source.run_id && runIdentity(r.portable_evidence) !== runIdentity(source))) {
    return [{ line: 0, message: "This source run was already imported with different provenance (synthetic flag, model, parameters or dataset)." }];
  }

  const ids = new Map(lines.map(({ line, value: v }) => [line, providerResponseId(v.case_id, v.portable_evidence, lineMetadata(v))]));
  if (!source && [...ids.values()].every((id) => id === null)) return [];

  const answered = lines.filter(({ value }) => value.portable_evidence?.status === "ok");
  const byCase = new Map(answered.map((l) => [l.value.case_id, l]));
  const byResponse = new Map(answered.map((l) => [responseKey(l.value.case_id, l.value.portable_evidence!), l.line]));
  const problems = new Map<number, string>();
  const elsewhere = new Map<number, string>();
  // Rows this source run already holds unchanged. They stay importable even if an older version let a copy in.
  const accepted = new Set<number>();
  /** Provider response ID → the answers already on file under it. */
  const onFile = new Map<string, Set<string>>();

  for (const run of previousRuns) {
    const sameSource = source !== undefined && run.portable_evidence?.run_id === source.run_id;
    for (const [caseId, traceId] of Object.entries(run.trace_ids)) {
      const trace = await getAgentTrace(agentId, traceId);
      const stored = PortableEvidence.safeParse(trace?.metadata.portable_evidence);
      const id = trace && providerResponseId(caseId, stored.success ? stored.data : undefined, trace.metadata);
      // A request that got no answer leaves nothing to contradict, even when it kept an ID.
      if (id && trace.output !== null) onFile.set(id, (onFile.get(id) ?? new Set()).add(outputHash(trace.output)));
      // The checks below compare envelopes, so they need one on both sides.
      if (!source || !run.portable_evidence) continue;
      const incoming = byCase.get(caseId);
      if (!trace || !stored.success) {
        if (sameSource && incoming) problems.set(incoming.line, `The stored copy of "${caseId}" is missing or unreadable, so this answer can't be checked against it.`);
        continue;
      }
      if (stored.data.status !== "ok") continue;
      if (!sameSource) {
        const line = byResponse.get(responseKey(caseId, stored.data));
        if (line !== undefined) {
          elsewhere.set(
            line,
            `This response was already imported under experiment ${stored.data.experiment_id}. One response can't belong to two experiments: export again with the original evidence-id.json.`,
          );
        }
      } else if (incoming) {
        const v = incoming.value;
        const now = answerHash(v.output ?? null, v.evidence ?? [], v.tool_calls ?? [], v.portable_evidence!);
        if (now === answerHash(trace.output ?? null, trace.evidence, trace.tool_calls, stored.data)) accepted.add(incoming.line);
        else problems.set(incoming.line, `"${caseId}" differs from the answer already imported for this source run.`);
      }
    }
  }
  for (const [line, message] of elsewhere) {
    if (!accepted.has(line) && !problems.has(line)) problems.set(line, message);
  }
  for (const { line, value: v } of lines) {
    const answers = onFile.get(ids.get(line) ?? "");
    const unanswered = Boolean(v.error) && (v.output ?? null) === null;
    if (answers && !unanswered && !answers.has(outputHash(v.output)) && !problems.has(line)) {
      problems.set(line, `"${v.case_id}" carries a provider response ID that is already on file with a different answer.`);
    }
  }
  return [...problems].sort(([a], [b]) => a - b).map(([line, message]) => ({ line, message }));
}
