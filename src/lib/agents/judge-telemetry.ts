import { sha256 } from "../storage/store";
import { PortableEvidence } from "./portable-evidence";
import type { AgentJudgeResult, AgentTrace } from "./schemas";

export type TelemetryStatus = "disabled" | "submitted" | "failed";

/** Langfuse's official OTLP/HTTP JSON endpoint. Only an explicit metadata allowlist crosses this boundary. */
export async function exportJudgeTelemetry(
  result: AgentJudgeResult,
  trace: AgentTrace,
  requestedModel: string,
  rubricSha256: string,
): Promise<TelemetryStatus> {
  if (process.env.EVALXIETY_LANGFUSE_ENABLED !== "true") return "disabled";
  try {
    const publicKey = process.env.EVALXIETY_LANGFUSE_PUBLIC_KEY?.trim();
    const secretKey = process.env.EVALXIETY_LANGFUSE_SECRET_KEY?.trim();
    if (!publicKey || !secretKey) return "failed";
    const endpoint = new URL(process.env.EVALXIETY_LANGFUSE_BASE_URL || "https://cloud.langfuse.com");
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return "failed";
    endpoint.pathname = `${endpoint.pathname.replace(/\/$/, "")}/api/public/otel/v1/traces`;

    const evidence = PortableEvidence.safeParse(trace.metadata.portable_evidence);
    const correlation = evidence.data?.correlation_id ?? `${trace.agent_id}/${trace.run_id}/${trace.case_id}`;
    const endMs = Date.parse(result.created_at) + result.latency_ms;
    const nanos = (ms: number) => (BigInt(Math.trunc(ms)) * BigInt(1_000_000)).toString();
    const usage = result.usage;
    const values: Record<string, string> = {
      "langfuse.observation.type": "generation",
      "langfuse.observation.model.name": sha256(result.model_id),
      "langfuse.observation.level": result.verdict === "ERROR" ? "ERROR" : "DEFAULT",
      "langfuse.version": "agent-judge-v1",
      "langfuse.observation.metadata": JSON.stringify({
        experiment_id: evidence.data?.experiment_id ?? null,
        run_id_sha256: sha256(evidence.data?.run_id ?? trace.run_id),
        correlation_id_sha256: sha256(correlation),
        case_id_sha256: sha256(trace.case_id),
        evaluator_version_sha256: sha256(result.judge_version),
        rubric_sha256: rubricSha256,
        requested_model_sha256: sha256(requestedModel),
        provider: result.execution_mode === "live" ? "anthropic" : "mock",
        status: result.verdict,
        latency_ms: result.latency_ms,
        estimated_cost_usd: result.cost_usd,
      }),
    };
    if (usage) values["langfuse.observation.usage_details"] = JSON.stringify({
      input: usage.input_tokens, output: usage.output_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens, cache_creation_input_tokens: usage.cache_creation_input_tokens,
    });
    if (result.cost_usd !== null) values["langfuse.observation.cost_details"] = JSON.stringify({ total: result.cost_usd });
    const eventId = sha256(result.judge_result_id);
    const payload = { resourceSpans: [{
      resource: { attributes: [{ key: "service.name", value: { stringValue: "evalxiety" } }] },
      scopeSpans: [{ scope: { name: "evalxiety.agent-judge" }, spans: [{
        traceId: eventId.slice(0, 32), spanId: eventId.slice(32, 48), name: "evalxiety.agent-judge", kind: 1,
        startTimeUnixNano: nanos(Date.parse(result.created_at)), endTimeUnixNano: nanos(endMs),
        attributes: Object.entries(values).map(([key, stringValue]) => ({ key, value: { stringValue } })),
      }] }],
    }] };
    const response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`,
        "x-langfuse-public-key": publicKey,
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) return "failed";
    const receipt: { partialSuccess?: { rejectedSpans?: number | string } } = await response.json();
    return Number(receipt.partialSuccess?.rejectedSpans ?? 0) === 0 ? "submitted" : "failed";
  } catch {
    return "failed";
  }
}
