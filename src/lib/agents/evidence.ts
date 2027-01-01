/** P0 MB-001 handoff: discovery only; never a certificate of live execution. */
export interface DiscoveryEvidence {
  version: "mb001-evidence-v1";
  evidence_stage: "discovery";
  execution_origin: "mock" | "live" | "unverified";
  external_run_id: string;
  source_trace_id: string;
  manifest_hash: string;
}

export type EvidenceCheck =
  | { kind: "legacy" }
  | { kind: "discovery"; evidence: DiscoveryEvidence }
  | { kind: "invalid"; message: string };

export function validateExternalEvidence(metadata: Record<string, unknown> | undefined, caseId: string): EvidenceCheck {
  if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, "evalxiety_evidence")) return { kind: "legacy" };
  const value = metadata.evalxiety_evidence;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { kind: "invalid", message: "evalxiety_evidence must be an object." };
  }
  const e = value as Partial<DiscoveryEvidence>;
  if (e.version !== "mb001-evidence-v1" || e.evidence_stage !== "discovery") {
    return { kind: "invalid", message: "Unsupported evidence contract or stage. MB-001 v1 is discovery only." };
  }
  if (e.execution_origin !== "mock" && e.execution_origin !== "live" && e.execution_origin !== "unverified") {
    return { kind: "invalid", message: "Invalid evidence execution origin." };
  }
  if (typeof e.external_run_id !== "string" ||
      !/^mb001-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-model-[01]$/.test(e.external_run_id) ||
      e.source_trace_id !== e.external_run_id + ":" + caseId ||
      typeof e.manifest_hash !== "string" || !/^[0-9a-f]{64}$/.test(e.manifest_hash)) {
    return { kind: "invalid", message: "Invalid external run, case trace or manifest identity." };
  }
  return { kind: "discovery", evidence: e as DiscoveryEvidence };
}
