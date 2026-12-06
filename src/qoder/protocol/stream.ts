import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  providerHeadersToRecord,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "../pi-ai.js";
import { RequestAbortScope } from "../abort.js";
import { resolveQoderIdentity } from "../auth/oauth.js";
import { getCachedModelConfig } from "../catalog.js";
import { buildAuthHeaders, getMachineId } from "../cosy.js";
import { readResponseText, withAbort } from "../http.js";
import { getQoderChatURL, getQoderModeForProvider, getQoderRegionConfig } from "../region.js";
import { MAX_STREAM_BUFFER_LENGTH } from "../util.js";
import { yieldToEventLoop } from "../yield.js";
import { currentFirstPayloadTimeoutMs, currentQoderSettings } from "../settings.js";
import { DeltaCoalescer } from "./delta-coalescer.js";
import { type DsmlParserEvent, DsmlToolCallParser } from "./dsml.js";
import type { ToolCallDelta } from "./tool-calls.js";
import { qoderEncodeBodyAsync } from "./encoding.js";
import { finishQoderRun, type QoderBusinessFinishAuth } from "./business.js";
import { buildQoderChatRequest, isResumeAttempt, QODER_RESUME_ATTEMPT } from "./request-builder.js";
import { QoderModelBusyError, parseModelBusyRejection } from "./model-busy.js";
import { buildContinuationContext, hasGeneratedContent, isResumableTimeout, relayContinuation } from "./resume.js";
import { type QoderRunBusiness, runTerminalStage } from "./run-state.js";
import { decodeQoderSseData } from "./sse.js";
import { isThinkingRequested, ThinkingSink } from "./thinking-sink.js";
import { ToolCallAccumulator } from "./tool-calls.js";
import { applyQoderUsage } from "./usage.js";

const SSE_LINES_PER_YIELD = 32;
type QoderStreamEvent = Parameters<AssistantMessageEventStream["push"]>[0];

/**
 * Normalize a delta's tool calls into the accumulator's native shape.
 *
 * qodercli accepts both the OpenAI `tool_calls` array and the legacy single
 * `function_call` object: it folds the old shape into `{index: 0, function}`
 * and, the first time the call becomes identifiable, gives it a synthetic
 * `fc_<chunk id>_<index>` id so later argument-only deltas can still key it.
 * Dropping or failing the legacy shape here would lose the call entirely.
 */
function normalizeToolCallDeltas(
  delta: { tool_calls?: ToolCallDelta[]; function_call?: { name?: string; arguments?: string } },
  chunkID?: string,
): ToolCallDelta[] {
  if (delta.tool_calls && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return delta.tool_calls;
  const legacy = delta.function_call;
  if (!legacy) return [];
  // The id is only minted when the name arrives: an arguments-only continuation
  // keys the same state through `index` and must not rename it.
  return legacy.name
    ? [{ index: 0, id: `fc_${chunkID ?? "chunk"}_0`, function: legacy }]
    : [{ index: 0, function: legacy }];
}

interface MappedFinishReason {
  stopReason: "stop" | "length" | "toolUse" | "error";
  errorMessage?: string;
}

/**
 * Map Qoder's OpenAI-style `finish_reason` to a pi stop reason. Unknown values
 * degrade to `error` with a diagnostic (like pi's own OpenAI provider) instead
 * of throwing mid-stream, so already-streamed content is still finalized.
 */
function mapFinishReason(reason: string): MappedFinishReason {
  switch (reason) {
    case "stop":
    case "end":
      return { stopReason: "stop" };
    case "length":
      return { stopReason: "length" };
    case "tool_calls":
    case "function_call":
      return { stopReason: "toolUse" };
    case "content_filter":
      return { stopReason: "error", errorMessage: "Qoder finish_reason: content_filter" };
    case "network_error":
      return { stopReason: "error", errorMessage: "Qoder finish_reason: network_error" };
    default:
      return { stopReason: "error", errorMessage: `Qoder finish_reason: ${reason}` };
  }
}

export function streamQoder(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();

  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };

  // Every stream knob comes from one settings snapshot, so a mid-flight
  // settings edit cannot change the coalescing interval under the running
  // stream.
  const settings = currentQoderSettings(options?.env);
  const coalescer = new DeltaCoalescer(settings.streamDeltaIntervalMs, (event) => stream.push(event));
  const pushEvent = (event: QoderStreamEvent): void => coalescer.push(event);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let response: Response | undefined;
  const abortScope = new RequestAbortScope({
    externalSignal: options?.signal,
    timeoutMs: options?.timeoutMs,
  });
  const throwIfAborted = (): void => abortScope.throwIfAborted();

  /**
   * Post the run's closing BUSINESS_FINISH event, detached and best-effort.
   *
   * The event is telemetry: qodercli never lets it fail or delay a reply, so it
   * runs on its own signal (an aborted caller must not cancel a request that is
   * already complete) and every failure is logged inside `finishQoderRun`.
   */
  const finishRun = (stopReason: string): void => {
    const pending = sessionAuth;
    if (!pending?.business?.id) return;
    void finishQoderRun(
      getQoderModeForProvider(model.provider),
      {
        sessionID: effectiveSessionID ?? "",
        business: pending.business,
        stage: runTerminalStage(stopReason),
      },
      pending.auth,
      new AbortController().signal,
      options?.fetch,
    );
  };

  const resumeAfterTimeout = async (): Promise<boolean> => {
    if (
      isResumeAttempt(options) ||
      options?.signal?.aborted ||
      !effectiveSessionID ||
      !hasGeneratedContent(output) ||
      output.content.some((block) => block.type === "toolCall")
    ) {
      return false;
    }

    const continuationContext = buildContinuationContext(context, output);
    const continuationOptions = {
      ...options,
      sessionId: effectiveSessionID,
      [QODER_RESUME_ATTEMPT]: 1,
    } as SimpleStreamOptions;
    const continuation = streamQoder(model, continuationContext, continuationOptions);
    await relayContinuation(output, continuation, pushEvent);
    return true;
  };
  let effectiveSessionID: string | undefined;
  /** Credentials the run's closing event needs; set once the request is built. */
  let sessionAuth: { auth: QoderBusinessFinishAuth; business?: QoderRunBusiness } | undefined;

  (async () => {
    try {
      throwIfAborted();
      const providerMode = getQoderModeForProvider(model.provider);

      const region = getQoderRegionConfig(providerMode);
      const accessToken = options?.apiKey;
      if (!accessToken) {
        throw new Error(
          providerMode === "cn"
            ? "Qoder CN credentials not set. Paste an access token on its card in Plugins > Qoder."
            : "Qoder credentials not set. Paste an access token on its card in Plugins > Qoder.",
        );
      }

      // Resolve the real Qoder identity from the job token. A cache miss would
      // otherwise send uid "qoder-user" and Qoder CN rejects it with
      // "Login expired" (105).
      const ident = await resolveQoderIdentity(accessToken, model.provider, providerMode, {
        signal: abortScope.signal,
        fetch: options?.fetch,
        timeoutMs: options?.timeoutMs,
      });
      throwIfAborted();

      // Both providers expose the upstream display_name (whitespace stripped)
      // as the pi id. Read the original key from cached/static config so the
      // gateway still receives identifiers such as `lite` or `qmodel`.
      const modelConfig = getCachedModelConfig(model.id, providerMode);
      if (!modelConfig?.key) {
        throw new Error(`Unknown Qoder model id: ${model.id}`);
      }

      await yieldToEventLoop();
      throwIfAborted();

      const identity = {
        userID: ident.userID || "qoder-user",
        name: ident.name || region.userNameFallback,
        email: ident.email || region.userEmailFallback,
        machineID: ident.machineID || getMachineId(),
      };
      const request = buildQoderChatRequest({
        model,
        context,
        options,
        providerMode,
        modelConfig,
        identity,
      });
      const reqBody = request.body;
      const qoderModel = request.upstreamModel;
      effectiveSessionID = request.sessionID;
      sessionAuth = {
        auth: {
          userID: identity.userID,
          authToken: accessToken,
          name: identity.name,
          email: identity.email,
          machineID: identity.machineID,
        },
        business: (reqBody as { business?: QoderRunBusiness }).business,
      };

      // Hooks see the logical JSON payload, not Qoder's encoded wire bytes.
      // Sign only after replacement/mutation so COSY hashes describe the actual body.
      const replacement = options?.onPayload
        ? await withAbort(Promise.resolve(options.onPayload(reqBody, model)), abortScope.signal)
        : undefined;
      const payload = replacement === undefined ? reqBody : replacement;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("Qoder onPayload must return a JSON object or undefined");
      }
      const bodyBytes = Buffer.from(JSON.stringify(payload));
      throwIfAborted();
      await yieldToEventLoop();
      // qoderEncodeBodyAsync writes the transformed body straight into a
      // preallocated Buffer, yielding to the event loop on large requests.
      const encodedBytes = await qoderEncodeBodyAsync(bodyBytes, abortScope.signal);
      throwIfAborted();

      const chatURL = getQoderChatURL(providerMode, model.baseUrl);

      const headers = buildAuthHeaders(encodedBytes, chatURL, {
        userID: identity.userID,
        authToken: accessToken,
        name: identity.name,
        email: identity.email,
        machineID: identity.machineID,
      });

      // A stalled body and a slow first byte use qodercli's two budgets.
      abortScope.startIdleWatch(settings.streamIdleTimeoutMs, currentFirstPayloadTimeoutMs(options?.env));

      const fetchPromise = (options?.fetch ?? fetch)(chatURL, {
        method: "POST",
        headers: providerHeadersToRecord(
          {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            "Cache-Control": "no-cache",
            "Accept-Encoding": "identity",
            // qodercli tags the inference call with the display name it resolved,
            // plus the run identity and session — not the raw catalog key the
            // request body already carries in model_config.
            "X-Qoder-Model": model.name,
            "X-Session-ID": request.sessionID,
            "X-RequestSet-ID": reqBody.request_set_id as string,
            // qodercli's infer signer tags the call with the upstream model key
            // and its catalog source (X-Model-Key/X-Model-Source); a live 1.1.106
            // capture carries both on every chat request.
            "X-Model-Key": request.upstreamModel,
            "X-Model-Source":
              typeof (reqBody.model_config as { source?: unknown } | undefined)?.source === "string"
                ? (reqBody.model_config as { source: string }).source
                : "system",
            // The global client pins the region header; the CN build sends none
            // (qodercli's sC() returns undefined when it runs as qoderclicn).
            ...(providerMode === "global" ? { "X-Qoder-Region": "2" } : {}),
            ...headers,
          },
          model.headers,
          options?.headers,
        ),
        // Buffer is a valid Uint8Array at runtime but not in DOM's BodyInit union.
        body: encodedBytes as unknown as BodyInit,
        signal: abortScope.signal,
      }).then((received) => {
        if (abortScope.signal.aborted) {
          void received.body?.cancel().catch(() => {});
          throwIfAborted();
        }
        return received;
      });
      response = await withAbort(fetchPromise, abortScope.signal);
      abortScope.resetIdle();
      if (options?.onResponse) {
        await withAbort(
          Promise.resolve(
            options.onResponse(
              {
                status: response.status,
                headers: Object.fromEntries(response.headers.entries()),
              },
              model,
            ),
          ),
          abortScope.signal,
        );
      }
      throwIfAborted();

      if (!response.ok) {
        const errText = await readResponseText(response, abortScope.signal);
        // A saturated model is retryable, and the envelope names the delay. The
        // busy fact travels as a typed error so the adapter can hand the
        // harness `RATE_LIMIT` + `providerRetryAfterMs` instead of a generic
        // provider failure the retry policy would not recognize.
        const busy = parseModelBusyRejection(errText);
        if (busy) {
          throw new QoderModelBusyError(
            `Qoder model is busy (10605 RESOURCE_LIMIT): ${errText}`,
            busy.retryAfterMs > 0 ? busy.retryAfterMs : undefined,
          );
        }
        throw new Error(`Qoder API request failed: ${response.status} ${response.statusText}. Response: ${errText}`);
      }

      reader = response.body?.getReader();
      if (!reader) throw new Error("No response body");
      const notifyProviderStreamEvent = async (event: unknown): Promise<void> => {
        if (!options?.onProviderStreamEvent) return;
        await withAbort(Promise.resolve(options.onProviderStreamEvent(event, model)), abortScope.signal);
      };
      const decoder = new TextDecoder();
      let buffer = "";

      const toolCalls = new ToolCallAccumulator(output, pushEvent);

      // Qoder streams can carry <thinking> markup even without an explicit
      // reasoning request, so tag parsing is on unless the host disabled it.
      // Older pi builds passed `false`/`"off"` before reasoning became a typed
      // ThinkingLevel option; keep tolerating those legacy values.
      const thinking = new ThinkingSink(output, stream, pushEvent, {
        parseTags: isThinkingRequested(options?.reasoning),
      });
      const dsmlParser = new DsmlToolCallParser();

      // DSML tool markup can be leaked through EITHER the reasoning_content or
      // the content channel. Feed both through the one parser so a wrapper that
      // splits across the two channels still reassembles and ids stay unique,
      // tagging every emitted text event with the channel it arrived on:
      // reasoning text lands in a thinking block, content text in the regular
      // text sink. Tool events are channel-agnostic and always become tool
      // calls (never shown as tags).
      const processDsmlEvent = (event: DsmlParserEvent, fromReasoning: boolean): void => {
        if (event.type === "text") {
          if (fromReasoning) thinking.pushReasoning(event.text);
          else thinking.pushContent(event.text);
          return;
        }

        thinking.boundary();
        if (event.type === "tool_start") {
          toolCalls.startDsmlCall(event.id, event.name);
          return;
        }

        toolCalls.appendDsmlArguments(event.id, event.arguments);
      };

      const processDsmlChunk = (content: string, fromReasoning: boolean): void => {
        for (const event of dsmlParser.processChunk(content)) processDsmlEvent(event, fromReasoning);
      };

      pushEvent({ type: "start", partial: output });

      // `data: [DONE]` is the end of the response. Break the read loop too, not
      // just the line loop: Qoder's gateway keeps the HTTP body open after the
      // sentinel, so waiting for `done` from reader.read() hung until the
      // server or the OS eventually closed the socket. The full reply had
      // already been streamed by then, so the agent looked stuck with no error.
      let sawDone = false;
      let linesSinceYield = 0;
      /** SSE event name of the next `data:` line (`event: finish` closes the reply). */
      let eventName: string | undefined;

      while (!sawDone) {
        const { done, value } = await withAbort(reader.read(), abortScope.signal);
        throwIfAborted();
        if (!done) abortScope.resetIdle();

        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        if (buffer.length > MAX_STREAM_BUFFER_LENGTH && !buffer.includes("\n")) {
          throw new Error(`Qoder SSE buffer exceeded ${MAX_STREAM_BUFFER_LENGTH} characters without a complete line`);
        }

        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        // A final data line need not end with a newline. Decode it before EOF validation.
        if (done && buffer) {
          lines.push(buffer);
          buffer = "";
        }
        if (buffer.length > MAX_STREAM_BUFFER_LENGTH) {
          throw new Error(`Qoder SSE buffer exceeded ${MAX_STREAM_BUFFER_LENGTH} characters without a complete line`);
        }

        for (const rawLine of lines) {
          const line = rawLine.trim();

          // An SSE event name applies to the `data:` line that follows it, and
          // the gateway names the closing frame `finish`.
          if (line.startsWith("event:")) {
            eventName = line.substring(6).trim();
            continue;
          }

          // Yield every N lines to keep the event loop responsive. The flush
          // inside is throttled by DELTA_FLUSH_INTERVAL_MS, so a fast stream
          // coalesces deltas instead of re-rendering once per SSE line.
          if (++linesSinceYield >= SSE_LINES_PER_YIELD) {
            linesSinceYield = 0;
            coalescer.flush();
            await yieldToEventLoop();
            throwIfAborted();
          }

          if (!line.startsWith("data:")) continue;

          try {
            const decoded = decodeQoderSseData(line.substring(5).trim(), eventName);
            eventName = undefined;
            if (decoded.type === "done") {
              sawDone = true;
              break;
            }
            if (decoded.type === "empty") continue;

            const inner = decoded.value;
            await notifyProviderStreamEvent(inner);
            if (inner.id) output.responseId = inner.id;
            if (inner.model) output.responseModel = inner.model;
            if (inner.usage) {
              applyQoderUsage(output.usage, inner.usage);
            }
            if (inner.choices && inner.choices.length > 0) {
              const choice = inner.choices[0];
              // qodercli reads the turn from `delta` and falls back to `message`:
              // some gateway variants stream whole messages instead of deltas.
              const delta = choice.delta ?? choice.message;

              if (delta) {
                // 1. Process reasoning/thinking content (API reasoning). DSML
                // tool calls are also sometimes leaked through this channel, so
                // route it through the DSML parser too: non-DSML reasoning text
                // becomes a thinking block, while any embedded tool call is
                // extracted and replayed as a real tool call instead of showing
                // up as literal tags inside the thinking.
                if (delta.reasoning_content) {
                  processDsmlChunk(delta.reasoning_content, true);
                }

                // 1b. Structured reasoning metadata (qodercli's reasoning_item):
                // summary text fills a reasoning channel the upstream left empty,
                // and an encrypted payload is redacted reasoning that has to be
                // replayed verbatim on the next round.
                if (delta.reasoning_item) {
                  thinking.pushReasoningItem(delta.reasoning_item);
                }

                // 1c. Opaque reasoning signature. qodercli streams it separately
                // from the reasoning text and expects it back unchanged; it rides
                // on the thinking block, which transform.ts replays.
                if (delta.signature) thinking.pushSignature(delta.signature);

                // 2. Process text content. DSML tool calls may be embedded in
                // delta.content when the gateway fails to expose tool_calls.
                if (delta.content) {
                  processDsmlChunk(delta.content, false);
                }
                // 3. Process native structured tool calls. The legacy
                // single-call `function_call` shape is normalized into the same
                // path so it is not silently dropped.
                for (const tc of normalizeToolCallDeltas(delta, inner.id)) toolCalls.processNativeDelta(tc);
              }

              if (choice.finish_reason) {
                output.rawStopReason = String(choice.finish_reason);
                const mapped = mapFinishReason(output.rawStopReason);
                output.stopReason = mapped.stopReason;
                if (mapped.errorMessage) output.errorMessage = mapped.errorMessage;
              }
            }
          } catch (e) {
            // Skipping a broken data event could silently corrupt text or tool JSON.
            if (e instanceof SyntaxError) throw new Error("Malformed Qoder SSE data");
            throw e;
          }
        }
        if (done) break;
      }

      throwIfAborted();
      if (output.stopReason === "pending") {
        if (!sawDone) throw new Error("Qoder stream ended before a terminal event (unexpected EOF)");
        // Some gateway variants send only [DONE], without a finish_reason.
        output.stopReason = "stop";
      }
      if (output.stopReason === "length" && output.content.some((block) => block.type === "toolCall")) {
        throw new Error("Qoder tool call was truncated by the output token limit");
      }

      // The reader is cancelled in finally so normal completion, parsing errors,
      // idle timeouts, and external aborts all release the connection.

      // Flush any text or DSML markup split across the final content delta.
      for (const event of dsmlParser.finalize()) processDsmlEvent(event, false);

      thinking.finalize();

      const hasToolCalls = toolCalls.finalize();
      if (hasToolCalls) {
        output.stopReason = "toolUse";
      } else if (output.stopReason === "toolUse") {
        throw new Error("Qoder finished with tool_calls but returned no tool calls");
      }
      if (output.stopReason === "error" || output.stopReason === "aborted") {
        throw new Error(output.errorMessage || "Qoder generation failed");
      }
      // Close the run like qodercli: only when this was the run's last model
      // request, i.e. the turn does not hand control back through tool calls.
      // A tool-call turn keeps the run open for its next round.
      if (output.stopReason !== "toolUse") finishRun(output.stopReason);
      pushEvent({
        type: "done",
        reason: output.stopReason,
        message: output,
      });
      stream.end();
    } catch (e: unknown) {
      let failure = e;
      if (isResumableTimeout(e) && !options?.signal?.aborted) {
        try {
          if (await resumeAfterTimeout()) {
            if (output.stopReason === "pending" || output.stopReason === "error" || output.stopReason === "aborted") {
              throw new Error("Qoder continuation ended without a usable stop reason");
            }
            pushEvent({
              type: "done",
              reason: output.stopReason,
              message: output,
            });
            stream.end();
            return;
          }
        } catch (resumeError) {
          failure = resumeError;
        }
      }
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = failure instanceof Error ? failure.message : String(failure);
      // The stream does not throw: it reports failures as this event. A busy
      // rejection therefore has to ride on the event, or the adapter can only
      // see a generic error and the harness loses the retry hint.
      if (failure instanceof QoderModelBusyError) {
        pushEvent({ type: "error", reason: output.stopReason, error: output, modelBusy: failure });
      } else {
        pushEvent({ type: "error", reason: output.stopReason, error: output });
      }
      try {
        stream.end();
      } catch {}
    } finally {
      coalescer.dispose();
      abortScope.dispose();
      if (reader) void reader.cancel().catch(() => {});
      else if (response) void response.body?.cancel().catch(() => {});
    }
  })();

  return stream;
}
