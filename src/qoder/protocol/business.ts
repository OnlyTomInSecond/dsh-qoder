import { buildAuthHeaders } from "../cosy.js";
import { debugLog } from "../debug.js";
import { fetchQoderJson } from "../http.js";
import { getQoderBaseUrl, type QoderMode } from "../region.js";
import { qoderEncodeBodyAsync } from "./encoding.js";
import type { QoderRunBusiness, QoderRunTerminalStage } from "./run-state.js";

/**
 * The run's closing event, as qodercli posts it.
 *
 * `POST /algo/api/v2/service/business/finish?Encode=1` with
 * `{ payload: JSON.stringify(event), encodeVersion: "1" }`, COSY-signed and
 * bearer/machine-identity authenticated. Qoder's ledger groups a run by
 * `business.id` and only learns it finished from this event, so a run left at
 * `stage:"processing"` cannot be closed or attributed to its model.
 */
export interface QoderBusinessFinishInput {
  sessionID: string;
  /** Run business object as sent on the wire (stable id/name/begin_at). */
  business: QoderRunBusiness;
  /** Terminal stage mapped from the run outcome. */
  stage: QoderRunTerminalStage;
}

export interface QoderBusinessFinishAuth {
  userID: string;
  authToken: string;
  name: string;
  email: string;
  machineID: string;
}

/** Build the BUSINESS_FINISH event exactly like qodercli's `finish()`. */
export function buildBusinessFinishEvent(
  input: QoderBusinessFinishInput,
  options?: { now?: number; eventID?: string },
): Record<string, unknown> {
  if (!input.business.id) throw new Error("Qoder business.finish requires a run business id");
  const now = options?.now ?? Date.now();
  return {
    event_time: now,
    event_type: "BUSINESS_FINISH",
    aid: "",
    rid: options?.eventID ?? crypto.randomUUID(),
    oid: "",
    yid: "",
    uid: "",
    event_data: {
      session_id: input.sessionID,
      // qodercli's finalize(): the stage becomes terminal and end_at is stamped.
      business: { ...input.business, stage: input.stage, end_at: now },
    },
  };
}

/**
 * Post the run's closing event.
 *
 * Best-effort by construction: qodercli treats the event as telemetry, so a
 * failure is logged rather than surfaced, and it can neither fail nor delay the
 * stream that produced it. The caller detaches it for the same reason.
 */
export async function finishQoderRun(
  mode: QoderMode,
  input: QoderBusinessFinishInput,
  auth: QoderBusinessFinishAuth,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    const url = `${getQoderBaseUrl(mode)}algo/api/v2/service/business/finish?Encode=1`;
    const payload = JSON.stringify(buildBusinessFinishEvent(input));
    const body = await qoderEncodeBodyAsync(Buffer.from(JSON.stringify({ payload, encodeVersion: "1" })), signal);
    const headers = buildAuthHeaders(body, url, auth);
    await fetchQoderJson(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
        body: body as unknown as BodyInit,
        signal,
      },
      { fetch: fetchImpl, signal },
    );
  } catch (error) {
    debugLog("qoder business.finish failed", error);
  }
}
