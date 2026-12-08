export type ApiError = { error: string; code?: string; details?: unknown };

export function jsonError(
  status: number,
  error: string,
  opts?: { code?: string; details?: unknown },
): Response {
  return Response.json({ error, code: opts?.code, details: opts?.details }, { status });
}
