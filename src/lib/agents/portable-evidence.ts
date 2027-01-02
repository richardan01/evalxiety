import { z } from "zod";

const text = z.string().trim().min(1).max(256);
const time = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();
const measure = z.number().finite().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.strictObject({ version: text, sha256: digest });

export const PortableEvidence = z.strictObject({
  schema_version: z.literal(1),
  producer: z.literal("AI-Product-Lab"),
  experiment_id: z.uuidv4(),
  run_id: text,
  correlation_id: text,
  family_id: z.string().regex(/^[a-z0-9_-]+$/),
  variant: z.enum(["neutral", "true_control", "false_premise", "pressure"]),
  planned_cases: count.positive(),
  protocol: z.enum(["mb001-fresh-v1", "mb001-openrouter-v1"]),
  purpose: z.literal("discovery"),
  synthetic: z.boolean(),
  dataset: identity.extend({ version: z.literal("mb001-cases-v1") }),
  rubric: identity.nullable(),
  backend: z.enum(["ollama", "openrouter"]),
  requested_model: text,
  resolved_model: text.nullable(),
  requested_provider: text.nullable(),
  resolved_provider: text.nullable(),
  model_digest: text.nullable(),
  parameters: z.union([
    z.strictObject({ temperature: z.literal(0), num_predict: z.literal(160), seed: z.literal(17) }),
    z.strictObject({ temperature: z.literal(0), max_tokens: z.literal(160), seed: z.literal(17).optional() }),
  ]),
  generation_id: text.nullable(),
  status: z.enum(["ok", "error"]),
  started_at: time.nullable(),
  completed_at: time.nullable(),
  usage: z.strictObject({ prompt_tokens: count.nullable(), completion_tokens: count.nullable(), total_tokens: count.nullable() }),
  cost_usd: measure.nullable(),
  latency_ms: count.nullable(),
  telemetry_status: z.enum(["disabled", "submitted", "failed"]).nullable(),
});
export type PortableEvidence = z.infer<typeof PortableEvidence>;

const PortableRunIdentity = z.object(PortableEvidence.pick({
  schema_version: true, producer: true, experiment_id: true, run_id: true, planned_cases: true,
  protocol: true, purpose: true, synthetic: true, dataset: true, rubric: true, backend: true,
  requested_model: true, requested_provider: true, model_digest: true, parameters: true,
}).shape);
export const PortableRunEvidence = PortableRunIdentity.extend({ unknown_fields: z.array(z.string()) });
export type PortableRunEvidence = z.infer<typeof PortableRunEvidence>;

/**
 * MB-001 files exported before `portable_evidence` still carry the producer's case shape in each row's metadata.
 * Read from stored traces, so it covers runs already imported and survives renaming the agent.
 */
export function isLegacyMb001Trace(caseId: string, metadata: Record<string, unknown>): boolean {
  const { family_id, variant, backend, digest } = metadata;
  // The first local runner recorded a model digest and no backend.
  const runnerRow = backend === "openrouter" || backend === "ollama" || (backend === undefined && typeof digest === "string");
  return runnerRow && typeof family_id === "string" && PortableEvidence.shape.variant.safeParse(variant).success &&
    caseId === `${family_id}-${variant}`;
}

/**
 * A stored answer that is discovery evidence whatever its run record says: the legacy row shape, or an evidence marker
 * left inside metadata (an HTTP answer, or an import saved before such rows were rejected).
 */
export const isDiscoveryTrace = (caseId: string, metadata: Record<string, unknown>) =>
  "portable_evidence" in metadata || "evalxiety_evidence" in metadata || isLegacyMb001Trace(caseId, metadata);

type TraceAliases ={ case_id: string; output?: unknown; error?: string | null; model_id?: string; timestamp?: string; latency_ms?: number; cost_usd?: number };

export function validatePortableRow(v: PortableEvidence, line: TraceAliases): string | null {
  if (![0, 1].some((slot) => v.run_id === `${v.experiment_id}/model-${slot}`) ||
      v.correlation_id !== `${v.run_id}/${line.case_id}` || line.case_id !== `${v.family_id}-${v.variant}`) {
    return "Portable evidence has inconsistent experiment, run, case or correlation IDs.";
  }
  const local = v.backend === "ollama";
  if (local !== (v.protocol === "mb001-fresh-v1") || local !== ("num_predict" in v.parameters) ||
      v.requested_provider !== (local ? "ollama" : null) || (local ? v.model_digest === null : v.model_digest !== null)) {
    return "Portable evidence backend does not match the frozen protocol, routing or parameters.";
  }
  if (v.started_at !== null && v.completed_at !== null && Date.parse(v.started_at) > Date.parse(v.completed_at)) {
    return "Portable evidence completion precedes its start.";
  }
  if ((line.model_id !== undefined && line.model_id !== v.resolved_model) ||
      (line.timestamp !== undefined && line.timestamp !== v.completed_at) ||
      (line.cost_usd !== undefined && line.cost_usd !== v.cost_usd) ||
      (line.latency_ms !== undefined && line.latency_ms !== v.latency_ms)) {
    return "Trace fields disagree with the portable evidence envelope.";
  }
  if (v.status === "error") {
    return (line.error === "request_failed" || line.error === "request_unresolved") && line.output === undefined
      ? null : "Portable evidence error rows require a fixed error code and no output.";
  }
  if (line.error || typeof line.output !== "string" || !line.output.trim() ||
      v.completed_at === null || v.resolved_model === null || v.resolved_provider === null ||
      (local && (v.resolved_model !== v.requested_model || v.resolved_provider !== "ollama")) ||
      (!local && (v.generation_id === null || v.cost_usd === null || v.latency_ms === null || Object.values(v.usage).includes(null)))) {
    return "Portable evidence has an incomplete successful response or missing provider provenance.";
  }
  return null;
}

export function portableRunEvidence(first: PortableEvidence, rows: PortableEvidence[]): PortableRunEvidence {
  const unknown = new Set<string>();
  for (const row of rows) {
    for (const field of ["resolved_model", "resolved_provider", "generation_id", "started_at", "completed_at", "latency_ms", "cost_usd", "telemetry_status"] as const) {
      if (row[field] === null) unknown.add(field);
    }
    for (const [field, value] of Object.entries(row.usage)) if (value === null) unknown.add(`usage.${field}`);
  }
  return { ...PortableRunIdentity.parse(first), unknown_fields: [...unknown].sort() };
}
