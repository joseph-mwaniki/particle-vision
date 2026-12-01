const VALID_MATCHERS = ["auto", "exhaustive", "sequential"] as const;
type ColmapMatcher = (typeof VALID_MATCHERS)[number];

function isValidMatcher(value: unknown): value is ColmapMatcher {
  return typeof value === "string" &&
    (VALID_MATCHERS as readonly string[]).includes(value);
}

export function validateTrainRequest(body: unknown): { jobId: string; matcher: ColmapMatcher } | { error: string } {
  if (!body || typeof body !== "object") {
    return { error: "Request body must be a JSON object" };
  }

  const { jobId, matcher: rawMatcher } = body as Record<string, unknown>;

  if (typeof jobId !== "string" || jobId.trim().length === 0) {
    return { error: "jobId is required and must be a non-empty string" };
  }

  if (!/^job_[a-z0-9]+$/.test(jobId)) {
    return { error: "jobId format is invalid" };
  }

  const matcher = rawMatcher ?? "auto";
  if (!isValidMatcher(matcher)) {
    return { error: `matcher must be one of: ${VALID_MATCHERS.join(", ")}` };
  }

  return { jobId, matcher };
}

export function validateWorkerCallback(body: unknown): { valid: true } | { error: string } {
  if (!body || typeof body !== "object") {
    return { error: "Request body must be a JSON object" };
  }

  const payload = body as Record<string, unknown>;

  if (typeof payload.job_id !== "string") {
    return { error: "job_id is required" };
  }

  if (typeof payload.status !== "string") {
    return { error: "status is required" };
  }

  if (typeof payload.progress !== "number") {
    return { error: "progress is required and must be a number" };
  }

  return { valid: true };
}
