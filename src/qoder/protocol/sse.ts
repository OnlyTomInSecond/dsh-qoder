import { QoderModelBusyError, parseModelBusyRejection } from "./model-busy.js";
import type { ToolCallDelta } from "./tool-calls.js";

/** OpenAI-shaped delta inside a Qoder chunk (reasoning + content + native tool calls). */
export interface QoderChatDelta {
  content?: string;
  reasoning_content?: string;
  tool_calls?: ToolCallDelta[];
}

export interface QoderChatChoice {
  finish_reason?: string;
  delta?: QoderChatDelta;
}

/** OpenAI-shaped chat chunk that Qoder wraps in its SSE envelope. */
export interface QoderChatChunk {
  id?: string;
  model?: string;
  usage?: unknown;
  error?: unknown;
  code?: unknown;
  message?: unknown;
  choices?: QoderChatChoice[];
}

/** qodercli's out-of-band frame prefix for stream notifications. */
const NOTIFICATION_PREFIX = "[NOTIFICATIONS]#";

export type QoderSsePayload = { type: "done" } | { type: "empty" } | { type: "payload"; value: QoderChatChunk };

/**
 * True for the two quota sentinels qodercli skips: `[NOT_EXCEED_QUOTA]` (still
 * allowed) and `[EXCEED_QUOTA]…` (over the limit). Neither is a chat chunk, so
 * treating them as data failed the whole stream with a parse error.
 */
function isQuotaSentinel(dataStr: string): boolean {
  return dataStr === "[NOT_EXCEED_QUOTA]" || dataStr.startsWith("[EXCEED_QUOTA]");
}

/**
 * True for a frame that carries no chat content. qodercli consumes both out of
 * band and keeps streaming, so they are skipped rather than surfaced as output.
 */
function isOutOfBand(dataStr: string): boolean {
  return dataStr.startsWith(NOTIFICATION_PREFIX) || isQuotaSentinel(dataStr);
}

/**
 * Decode one `data:` line from Qoder's SSE gateway.
 *
 * The gateway wraps each OpenAI-shaped chunk in an outer envelope
 * (`{ statusCodeValue, body }`) where `body` is a JSON string. The `[DONE]`
 * sentinel arrives both bare and wrapped in an envelope, and both end the
 * reply. Throws on a non-200 envelope status or an error payload; a malformed
 * line surfaces as `SyntaxError` for the caller to translate.
 *
 * `event` is the SSE event name of this frame. qodercli does not treat a
 * non-200 envelope as an error when the frame is the stream's `finish` event —
 * the reply already completed — and it checks the `[DONE]` sentinel before any
 * status check, so a completed reply is not failed by a trailing error frame.
 */
export function decodeQoderSseData(dataStr: string, event?: string): QoderSsePayload {
  if (dataStr === "[DONE]") return { type: "done" };
  if (isOutOfBand(dataStr)) return { type: "empty" };

  const envelope = JSON.parse(dataStr) as { statusCodeValue?: number; body?: string };
  const innerStr = envelope.body;
  // A completed reply: the gateway still tags the frame with its own status.
  if (innerStr === "[DONE]") return { type: "done" };
  if (envelope.statusCodeValue && envelope.statusCodeValue !== 200 && event !== "finish") {
    throw new Error(`Upstream status ${envelope.statusCodeValue}: ${envelope.body}`);
  }

  if (!innerStr) return { type: "empty" };
  if (isOutOfBand(innerStr)) return { type: "empty" };

  const value = JSON.parse(innerStr) as QoderChatChunk;
  if (value.error || (value.code && value.message && !value.choices)) {
    const error = value.error ?? value;
    const text = typeof error === "string" ? error : JSON.stringify(error);
    // A busy model can also arrive in-band rather than as an HTTP status, so
    // the same typed rejection is raised here for the adapter to classify.
    const busy = parseModelBusyRejection(error);
    if (busy) throw new QoderModelBusyError(`Qoder model is busy (10605 RESOURCE_LIMIT): ${text}`, busy.retryAfterMs > 0 ? busy.retryAfterMs : undefined);
    throw new Error(`Qoder upstream error: ${text}`);
  }
  return { type: "payload", value };
}
