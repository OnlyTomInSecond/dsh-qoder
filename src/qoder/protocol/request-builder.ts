import crypto from "node:crypto";
import {
  type Api,
  clampThinkingLevel,
  getCurrentSystemMessage,
  getSystemMessageText,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
  withoutInitialSystemMessage,
} from "../pi-ai.js";
import type { QoderIdentity } from "../auth/oauth.js";
import type { QoderModelEntry } from "../catalog.js";
import { getQoderSessionType, type QoderMode } from "../region.js";
import { currentQoderSettings } from "../settings.js";
import { getQoderRunIdentity } from "./run-state.js";
import { markPromptCacheTail } from "./cache-control.js";
import { contentToText, transformMessagesForQoder, transformTools } from "./transform.js";

/** Private option used only between the initial stream and its one resume attempt. */
export const QODER_RESUME_ATTEMPT = "__qoderResumeAttempt";

/** Maximum length of Qoder's `session_id` (upstream `prompt_cache_key`). */
const MAX_PROMPT_CACHE_KEY_LENGTH = 64;

type InternalStreamOptions = SimpleStreamOptions & Record<string, unknown>;

/** True while running the internal continuation of a timed-out stream. */
export function isResumeAttempt(options?: SimpleStreamOptions): boolean {
  return (options as InternalStreamOptions | undefined)?.[QODER_RESUME_ATTEMPT] === 1;
}

function stableHash(prefix: string, ...inputs: string[]): string {
  const hash = crypto.createHash("sha256");
  hash.update(prefix);
  for (const input of inputs) {
    hash.update("\0");
    hash.update(input);
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * Resolve the bounded prompt-cache key, preserving it across an internal resume.
 *
 * When the host supplies no `sessionId`, the fallback is derived from
 * `fallbackSeed` (the conversation's system prompt + first user turn) instead
 * of a fresh UUID: a per-request random id defeats both upstream prompt-cache
 * affinity and the run coalescing in run-state.ts.
 */
function resolveSessionID(
  userID: string,
  qoderModel: string,
  options?: SimpleStreamOptions,
  fallbackSeed = "",
): string {
  const supplied = options?.sessionId;
  if (isResumeAttempt(options) && supplied) return supplied;
  if (!supplied) {
    return `qoder-session-${stableHash("qoder-session", userID, qoderModel, fallbackSeed)}`;
  }

  const readable = `qoder-session-${userID}-${qoderModel}-${supplied}`;
  return readable.length <= MAX_PROMPT_CACHE_KEY_LENGTH
    ? readable
    : `qoder-session-${stableHash("qoder-session", userID, qoderModel, supplied)}`;
}

export interface QoderChatRequestInput {
  model: Model<Api>;
  context: TranscriptContext;
  options?: SimpleStreamOptions;
  providerMode: QoderMode;
  /** Catalog/static config for `model.id`; `key` must be present. */
  modelConfig: QoderModelEntry;
  identity: QoderIdentity;
}

export interface QoderChatRequest {
  /** Logical JSON payload seen by `onPayload` and COSY signing. */
  body: Record<string, unknown>;
  /** Upstream model key sent to the gateway (`model_config.key`). */
  upstreamModel: string;
  /** Session id forwarded as `prompt_cache_key`; stable across a resume. */
  sessionID: string;
}

/** Resolve the output cap from the configured default and any host limits. */
function resolveMaxTokens(
  model: Model<Api>,
  settings: ReturnType<typeof currentQoderSettings>,
  options?: SimpleStreamOptions,
): number {
  // Qoder's catalog exposes no per-model output cap, so the configured cap
  // (`maxOutputTokens`, qodercli's 32K by default) is the source of truth.
  // Output tokens carry the highest per-token price, so a bigger ceiling only
  // lets a runaway reasoning chain cost more. The model metadata and the caller
  // can still lower it (e.g. compaction at 40K).
  let maxTokens = settings.maxOutputTokens;
  for (const limit of [model.maxTokens, options?.maxTokens]) {
    if (limit === undefined) continue;
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("Qoder maxTokens must be a positive integer");
    maxTokens = Math.min(maxTokens, limit);
  }
  return maxTokens;
}

/**
 * Map pi's thinking level (`options.reasoning`) to Qoder's request fields.
 *
 * Confirmed from @qoder-ai/qodercli: the chat body carries `reasoning_effort`
 * ("none"|"low"|"medium"|"high"|"xhigh"|"max") and `enable_thinking` (bool)
 * inside `parameters`, alongside `max_tokens`. This mirrors the pi-ai OpenAI
 * provider: clamp the requested level to what the model advertises via
 * `thinkingLevelMap`, then map to the upstream effort name.
 */
function buildParameters(
  model: Model<Api>,
  modelConfig: QoderModelEntry,
  settings: ReturnType<typeof currentQoderSettings>,
  options?: SimpleStreamOptions,
): Record<string, unknown> {
  const parameters: Record<string, unknown> = {
    max_tokens: resolveMaxTokens(model, settings, options),
    // qodercli's `context_length` reports the context window the model was
    // configured with (its `max_input_tokens`). Ours is the tier this plugin
    // compacts at, which is what it already declares in model_config; keeping
    // both in step means a request never claims a tier it is not using.
    context_length: model.contextWindow,
  };
  if (options?.temperature !== undefined) parameters.temperature = options.temperature;
  // Only when the host asks: qodercli sets tool_choice only for a prompt that
  // carries one, so the default wire body stays unchanged.
  if (options?.toolChoice !== undefined) parameters.tool_choice = options.toolChoice;

  const requestedLevel = options?.reasoning;
  const clamped = requestedLevel ? clampThinkingLevel(model, requestedLevel) : undefined;
  const reasoningLevel = clamped === "off" ? undefined : clamped;
  if (!reasoningLevel) {
    // No reasoning level selected (or clamped to off): explicitly disable
    // thinking so the model does not reason by default.
    parameters.enable_thinking = false;
    return parameters;
  }

  parameters.enable_thinking = true;
  // Effort-based models advertise concrete effort names in the map
  // (low/medium/xhigh/max). Toggle-only models map every level to
  // "enabled"/"disabled" and accept no effort value — only the on/off switch
  // matters, so we send enable_thinking alone.
  const mapped = model.thinkingLevelMap?.[reasoningLevel];
  const effort = mapped && mapped !== "enabled" && mapped !== "disabled" ? mapped : reasoningLevel;
  // Only send reasoning_effort when the upstream model actually exposes effort
  // levels (thinking_config.enabled.efforts).
  if (modelConfig.thinking_config?.enabled?.efforts && typeof effort === "string") {
    parameters.reasoning_effort = effort;
  }
  return parameters;
}

/**
 * Project the catalog entry onto the model_config shape qodercli posts.
 *
 * The catalog entry is not the wire object: qodercli's `model_config` is
 * `{key, display_name, model, is_vl, is_reasoning, max_input_tokens, source,
 * format, api_key, url}`. Forwarding the raw entry instead ships fields the
 * client never sends — `context_config`, `thinking_config`, `enable`,
 * `price_factor` — and omits ones it always sends (`model: ""`, `format`,
 * `source`, `api_key`, `url`).
 *
 * `is_reasoning` is decided by the caller, because the gateway routes a model as
 * reasoning-enabled from this flag and it must agree with `enable_thinking`.
 */
export function projectQoderModelConfig(
  modelConfig: QoderModelEntry,
  options: { isReasoning: boolean },
): Record<string, unknown> {
  const projected: Record<string, unknown> = {
    key: modelConfig.key,
    // qodercli uses a local-machine marker for a custom model and an empty
    // string for a catalog one; there is no custom-model path here.
    model: "",
    is_vl: modelConfig.is_vl === true,
    is_reasoning: options.isReasoning,
  };
  if (typeof modelConfig.display_name === "string") projected.display_name = modelConfig.display_name;
  if (typeof modelConfig.max_input_tokens === "number") projected.max_input_tokens = modelConfig.max_input_tokens;
  projected.source = typeof modelConfig.source === "string" ? modelConfig.source : "system";
  projected.format = "openai";
  projected.api_key = "";
  projected.url = "";
  return projected;
}

/**
 * Build the logical Qoder chat payload for one model round.
 *
 * Pure with respect to I/O: identity and model config are resolved by the
 * caller, so the resulting body can be asserted directly in tests instead of
 * being decoded out of the wire-encoded request.
 */
export function buildQoderChatRequest(input: QoderChatRequestInput): QoderChatRequest {
  const { model, context, options, providerMode, modelConfig, identity } = input;
  const qoderModel = modelConfig.key;
  if (!qoderModel) throw new Error(`Unknown Qoder model id: ${model.id}`);

  // 0.99.x passes a normalized TranscriptContext: the system prompt and tool
  // declarations are folded into the transcript's leading system message
  // instead of being top-level fields. Read them back with the transcript
  // helpers, and strip that system message from the list before mapping history
  // to Qoder's OpenAI-shaped messages. The resolved prompt is then sent as one
  // leading system message.
  const transcriptMessages = withoutInitialSystemMessage(context.messages);
  const settings = currentQoderSettings(options?.env);
  const normalizedMessages = transformMessagesForQoder(transcriptMessages, settings.replayReasoning);
  // Resolve the current prompt and tool set in a single transcript pass:
  // getCurrentSystemPrompt() would re-walk the messages (and re-resolve the
  // tools internally) on top of the getCurrentTools() call below.
  const currentSystem = getCurrentSystemMessage(context.messages);
  const systemText = currentSystem ? getSystemMessageText(currentSystem) : "";

  let lastUserText = "";
  for (let i = normalizedMessages.length - 1; i >= 0; i--) {
    if (normalizedMessages[i].role === "user") {
      lastUserText = contentToText(normalizedMessages[i].content);
      break;
    }
  }

  // Use a stable session id when pi provides one (per agent session) so the
  // Qoder server can maintain prompt cache affinity across consecutive
  // requests. Qoder forwards session_id as prompt_cache_key upstream. Without a
  // host session id, derive one from the conversation's opening turns so
  // consecutive tool rounds keep the same affinity and run identity.
  const fallbackSeed = `${systemText}\0${contentToText(normalizedMessages[0]?.content ?? "")}`;
  const sessionID = resolveSessionID(identity.userID, qoderModel, options, fallbackSeed);

  const currentTools = currentSystem?.toolsAdded ?? [];
  const toolsRaw = currentTools.length > 0 ? transformTools(currentTools) : undefined;
  const parameters = buildParameters(model, modelConfig, settings, options);
  // `buildParameters` sets `enable_thinking` on every path, so the resolved
  // thinking flag is readable from it rather than threaded out separately.
  const thinkingEnabled = parameters.enable_thinking === true;

  // Qoder groups billing/records per agentic "run". qodercli keeps one
  // request_set_id + business.id per run (created at run start, threaded through
  // every tool round/retry/subagent); infer the run boundary from the message
  // tail and reuse the run identity.
  const { requestSetId, business } = getQoderRunIdentity({
    mode: providerMode,
    model: qoderModel,
    sessionId: sessionID,
    messages: normalizedMessages,
    lastUserText,
    resume: isResumeAttempt(options),
    product: "cli",
  });
  const requestID = crypto.randomUUID();

  const body: Record<string, unknown> = {
    // request_id / chat_record_id are per-request (qodercli sets
    // chat_record_id = request_id); request_set_id is the run-scoped id.
    request_id: requestID,
    request_set_id: requestSetId,
    chat_record_id: requestID,
    session_id: sessionID,
    stream: true,
    chat_task: "FREE_INPUT",
    is_reply: true,
    is_retry: isResumeAttempt(options),
    source: 1,
    version: "3",
    // qodercli's own default per build: `qoderclicn` for the CN client,
    // `qodercli` for the global one (QODER_SESSION_TYPE overrides both).
    session_type: getQoderSessionType(providerMode, options?.env),
    agent_id: "agent_common",
    task_id: "common",
    aliyun_user_type: "",
    // qodercli's `resolveSystem()`: the transcript's leading system messages,
    // folded into one string. The leading role:system message below is what the
    // model actually reads; this field mirrors what the CLI posts alongside it.
    system: systemText,
    // qodercli's `lAt()` marks the prompt tail with a prompt-cache marker
    // (`{cache_control:{type:"ephemeral"}}`) right before sending, so the server
    // can reuse everything up to the newest turn. A captured 1.1.106 tool round
    // carries it on the last `tool` message.
    messages: markPromptCacheTail(
      systemText ? [{ role: "system", content: systemText }, ...normalizedMessages] : normalizedMessages,
    ),
    tools: toolsRaw || [],
    parameters,
    chat_context: {
      chatPrompt: "",
      imageUrls: null,
      extra: {
        context: [],
        modelConfig: {
          key: qoderModel,
          is_reasoning: thinkingEnabled && !!modelConfig.is_reasoning,
        },
        originalContent: lastUserText,
      },
      features: [],
      text: lastUserText,
    },
    // qodercli's model_config, not the raw catalog entry: the extra catalog keys
    // (context_config, thinking_config, enable, price_factor) are not part of the
    // client's wire shape, and is_reasoning must agree with enable_thinking.
    model_config: projectQoderModelConfig(modelConfig, {
      isReasoning: thinkingEnabled && !!modelConfig.is_reasoning,
    }),
    // Stable per run: same id/name/begin_at across the run's requests; stage
    // advances init -> start -> processing like qodercli's lifecycle.
    business,
  };

  return { body, upstreamModel: qoderModel, sessionID };
}
