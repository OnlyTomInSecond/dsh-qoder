/**
 * Qoder's "model is busy" rejection, recognized so the harness can retry it.
 *
 * The scheduler answers a saturated model with error code 10605 and a nested
 * `{ isQueued, serviceAvailable, retryAfterSeconds }` payload. qodercli treats
 * `isQueued:false` + `serviceAvailable:true` as "ready" and re-sends after
 * `retryAfterSeconds`; without recognizing it, one transient rejection kills
 * the whole turn.
 *
 * The waiting itself is deliberately NOT done here. qodercli polls
 * `/algo/api/v2/service/ask/queue/status` because it owns its request loop; on
 * this harness the equivalent is the caller: a `RATE_LIMIT` failure carrying
 * `providerRetryAfterMs` is what DSH's retry plugin schedules its backoff from,
 * so pacing stays with the host that owns retry state (and its per-session
 * budget) instead of being reimplemented inside a stream.
 */

/** Qoder's error code for a saturated model. */
const MODEL_BUSY_CODE = "10605";

/** A recognized busy rejection, with the delay the server asked for. */
export interface ModelBusyQueueSnapshot {
  /** `retryAfterSeconds` as milliseconds; 0 when the server sent no hint. */
  retryAfterMs: number;
}

/** Parse `unknown | JSON string` layers until an object is found (bounded). */
function parseJsonObject(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4) return undefined;
  if (typeof value === "string") {
    try {
      return parseJsonObject(JSON.parse(value), depth + 1);
    } catch {
      return undefined;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Recognize Qoder's model-busy envelope and extract the retry hint.
 *
 * Envelope body shape (three nested JSON layers):
 *   {code:"403",message:"{\"code\":\"10605\",\"message\":\"{\\\"isQueued\\\":false,...}\",\"subCode\":\"RESOURCE_LIMIT\"}"}
 *
 * Only the documented 10605 code and the observed ready combination
 * (`isQueued:false` + `serviceAvailable:true`) are eligible: a real queue, a
 * missing flag, or any other code keeps the previous failure behavior, so this
 * cannot turn an ordinary error into a retry. `subCode` is diagnostic only.
 */
export function parseModelBusyRejection(body: unknown): ModelBusyQueueSnapshot | undefined {
  const outer = parseJsonObject(body);
  const busy = parseJsonObject(outer?.message);
  if (busy?.code !== MODEL_BUSY_CODE) return undefined;
  const queue = parseJsonObject(busy.message);
  if (!queue) return undefined;
  if (queue.isQueued !== false || queue.serviceAvailable !== true) return undefined;
  const seconds = queue.retryAfterSeconds;
  const retryAfterMs =
    typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
  return { retryAfterMs };
}

/** A busy rejection raised while the reply was streaming. */
export class QoderModelBusyError extends Error {
  constructor(
    message: string,
    /** Delay the server asked for; undefined when it sent no hint. */
    readonly retryAfterMs: number | undefined,
  ) {
    super(message);
    this.name = "QoderModelBusyError";
  }
}
