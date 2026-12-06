// Offline check of the wire contract: the chat body, the SSE rules, the run
// identity, the run's closing event, and how a busy model reaches the harness.
// No network, no DSH install.
//
// Each case is a field qodercli sends or a frame it tolerates, so a drift here
// means requests the official client makes would fail from this plugin.
import { build } from "esbuild";
import { rm, writeFile } from "node:fs/promises";

// The modules are TypeScript; bundle one probe entry that re-exports exactly what
// the checks drive, then import the bundle.
await writeFile(".protocol-smoke-entry.ts", `
export { buildBusinessFinishEvent } from "./src/qoder/protocol/business.js";
export { parseModelBusyRejection } from "./src/qoder/protocol/model-busy.js";
export { buildQoderChatRequest } from "./src/qoder/protocol/request-builder.js";
export { clearQoderRunRegistry, getQoderRunIdentity, runTerminalStage } from "./src/qoder/protocol/run-state.js";
export { decodeQoderSseData } from "./src/qoder/protocol/sse.js";
export { transformMessagesForQoder } from "./src/qoder/protocol/transform.js";
export { QoderStreamError } from "./src/stream-bridge.js";
export { bridgeStream } from "./src/stream-bridge.js";
`, "utf8");
await build({
  entryPoints: [".protocol-smoke-entry.ts"],
  outfile: ".protocol-smoke/probe.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "error",
  external: ["@deepseek-ai/schemastery"],
});

const {
  bridgeStream, buildBusinessFinishEvent, buildQoderChatRequest, clearQoderRunRegistry, decodeQoderSseData,
  getQoderRunIdentity, parseModelBusyRejection, QoderStreamError, runTerminalStage, transformMessagesForQoder,
} = await import("../.protocol-smoke/probe.mjs");
let failures = 0;
function check(label, condition, detail) {
  if (condition) return;
  failures += 1;
  console.error(`FAIL ${label}${detail === undefined ? "" : `: ${detail}`}`);
}

/* ---- run identity and the closing event -------------------------------- */

clearQoderRunRegistry();
const user = (text) => [{ role: "user", content: text }];
const first = getQoderRunIdentity({
  mode: "global", model: "dfmodel", sessionId: "s1", messages: user("hi there"), lastUserText: "hi there", product: "cli",
});
check("business carries the upstream model key", first.business.model_key === "dfmodel", JSON.stringify(first.business));
check("a run starts at stage start", first.business.stage === "start", first.business.stage);

// A tool round continues the run rather than opening a second one.
const toolRound = [
  { role: "user", content: "hi there" },
  { role: "assistant", content: " ", tool_calls: [{ id: "c1" }] },
  { role: "tool", tool_call_id: "c1", content: "done" },
];
const second = getQoderRunIdentity({
  mode: "global", model: "dfmodel", sessionId: "s1", messages: toolRound, lastUserText: "hi there", product: "cli",
});
check("a tool round reuses the run id", second.business.id === first.business.id);
check("a tool round keeps the model key", second.business.model_key === "dfmodel");
check("a later round advances to processing", second.business.stage === "processing", second.business.stage);

check("a completed run maps to complete", runTerminalStage("stop") === "complete");
check("an aborted run maps to abort", runTerminalStage("aborted") === "abort");
check("a failed run maps to error", runTerminalStage("error") === "error");

const event = buildBusinessFinishEvent(
  { sessionID: "s1", business: first.business, stage: "complete" },
  { now: 1_700_000_000_000, eventID: "rid-1" },
);
check("the closing event is a BUSINESS_FINISH", event.event_type === "BUSINESS_FINISH");
check("the closing event carries its own id", event.rid === "rid-1", String(event.rid));
check("the closing event names the session", event.event_data.session_id === "s1");
check("the closing event stamps the terminal stage", event.event_data.business.stage === "complete");
check("the closing event stamps end_at", event.event_data.business.end_at === 1_700_000_000_000);
check("the closing event repeats the run model key", event.event_data.business.model_key === "dfmodel");
check("the closing event keeps the run id", event.event_data.business.id === first.business.id);

/* ---- SSE status rules -------------------------------------------------- */

check("[DONE] ends the reply", decodeQoderSseData("[DONE]").type === "done");
check("a notification frame is skipped", decodeQoderSseData('[NOTIFICATIONS]# {"a":1}').type === "empty");
check("the under-quota sentinel is skipped", decodeQoderSseData("[NOT_EXCEED_QUOTA]").type === "empty");
check("the over-quota sentinel is skipped", decodeQoderSseData("[EXCEED_QUOTA] over").type === "empty");
check("a wrapped [DONE] wins over a non-200 status",
  decodeQoderSseData(JSON.stringify({ statusCodeValue: 500, body: "[DONE]" })).type === "done");
check("a non-200 finish frame is not an error",
  decodeQoderSseData(JSON.stringify({ statusCodeValue: 500, body: "" }), "finish").type === "empty");
check("a wrapped notification is skipped",
  decodeQoderSseData(JSON.stringify({ statusCodeValue: 200, body: "[NOTIFICATIONS]# x" })).type === "empty");
let threw = false;
try {
  decodeQoderSseData(JSON.stringify({ statusCodeValue: 500, body: "boom" }));
} catch { threw = true; }
check("a non-200 data frame still fails the stream", threw);

// Frames that parse as JSON but carry no reply. qodercli returns early on both
// before touching `choices`; treating them as chunks used to be harmless only
// by accident.
check("a notification chunk is skipped",
  decodeQoderSseData(JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ notifications: [{ id: "n" }] }) })).type === "empty");
check("a firstTokenDuration frame is skipped",
  decodeQoderSseData(JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ firstTokenDuration: 12 }) })).type === "empty");

// qodercli's error rule: an `error` key, or a non-0/200 `code` on a frame
// without `choices`.
const inner = (value) => JSON.stringify({ statusCodeValue: 200, body: JSON.stringify(value) });
threw = false;
try {
  decodeQoderSseData(inner({ error: { message: "boom" } }));
} catch { threw = true; }
check("a frame carrying an error key fails the stream", threw);
threw = false;
try {
  decodeQoderSseData(inner({ code: "500", message: "boom" }));
} catch { threw = true; }
check("a code+message frame without choices fails the stream", threw);
check("a reply tagged code 0 still streams",
  decodeQoderSseData(inner({ code: "0", choices: [{ delta: { content: "OK" } }] })).type === "payload");
check("a frame tagged code 200 is not an error", decodeQoderSseData(inner({ code: "200", message: "ok" })).type === "payload");

/* ---- the model-busy envelope ------------------------------------------- */

/** The three-layer envelope Qoder answers a saturated model with. */
const busyEnvelope = (queue) => JSON.stringify({
  code: "403",
  message: JSON.stringify({ code: "10605", message: JSON.stringify(queue), subCode: "RESOURCE_LIMIT" }),
});

const ready = parseModelBusyRejection(busyEnvelope({ isQueued: false, serviceAvailable: true, retryAfterSeconds: 7 }));
check("a busy envelope is recognized", ready !== undefined, JSON.stringify(ready));
check("its retry hint becomes milliseconds", ready?.retryAfterMs === 7000, String(ready?.retryAfterMs));
check("a missing hint yields no delay",
  parseModelBusyRejection(busyEnvelope({ isQueued: false, serviceAvailable: true }))?.retryAfterMs === 0);
check("a real queue is not retryable",
  parseModelBusyRejection(busyEnvelope({ isQueued: true, serviceAvailable: true })) === undefined);
check("an unavailable service is not retryable",
  parseModelBusyRejection(busyEnvelope({ isQueued: false, serviceAvailable: false })) === undefined);
check("a missing ready flag is not retryable",
  parseModelBusyRejection(busyEnvelope({ serviceAvailable: true })) === undefined);
check("another error code is not retryable", parseModelBusyRejection(JSON.stringify({ code: "500", message: "{}" })) === undefined);
check("an ordinary error body is not retryable", parseModelBusyRejection("Qoder API request failed: 500") === undefined);

/* ---- how a busy model reaches the harness ------------------------------ */

// DSH's retry plugin schedules from `failure.providerRetryAfterMs`, so the
// delay must be a positive finite number when there is one and absent when
// there is not — a 0 or NaN there is rejected outright.
const limiter = new QoderStreamError("model is busy", "RATE_LIMIT", 7000);
check("a busy rejection becomes a RATE_LIMIT failure", limiter.failure.code === "RATE_LIMIT", limiter.failure.code);
check("the harness sees the server's delay", limiter.failure.providerRetryAfterMs === 7000, JSON.stringify(limiter.failure));
check("no hint leaves the field absent",
  !("providerRetryAfterMs" in new QoderStreamError("busy", "RATE_LIMIT").failure));
check("an ordinary failure stays non-retryable",
  new QoderStreamError("boom").failure.code === "PROVIDER_ERROR"
  && !("providerRetryAfterMs" in new QoderStreamError("boom").failure));

/* ---- a busy model reaches the harness as a retryable rate limit -------- */

/** An `error` event as the stream emits it, with or without the busy marker. */
const busyEvent = (modelBusy, content = []) => ({
  type: "error", reason: "error", modelBusy,
  error: { role: "assistant", content, stopReason: "error", errorMessage: "model is busy", usage: {} },
});

/**
 * Drain a bridge and report what it raised. A busy rejection surfaces as the
 * typed `QoderModelBusyError` (the adapter is what turns it into a failure), so
 * both shapes are normalized here.
 */
async function bridgeFailure(...events) {
  async function* source() { yield* events; }
  try {
    for await (const _ of bridgeStream(source())) { /* drain */ }
  } catch (error) {
    return error.failure ?? { code: error.code, retryAfterMs: error.retryAfterMs };
  }
  return undefined;
}

/** The deltas a stream emits before it can fail, so the bridge sees output. */
const textThenNothing = (index) => [
  { type: "text_start", contentIndex: index, partial: { content: [] } },
  { type: "text_delta", contentIndex: index, delta: "hello", partial: { content: [] } },
];

const busyFailure = await bridgeFailure(busyEvent({ retryAfterMs: 3000 }));
// The bridge raises the typed rejection; the adapter is what labels it
// RATE_LIMIT, so both facts are asserted: the type here, the label below.
check("a busy rejection stays typed for the adapter",
  busyFailure?.retryAfterMs === 3000 && busyFailure?.code === undefined, JSON.stringify(busyFailure));
check("the server's delay survives the bridge", busyFailure?.retryAfterMs === 3000, JSON.stringify(busyFailure));

// Content already handed over means a retry would duplicate it: the same event
// must stay an ordinary, non-retryable failure.
const afterOutput = await bridgeFailure(
  ...textThenNothing(0), busyEvent({ retryAfterMs: 3000 }, [{ type: "text", text: "hello" }]),
);
check("a busy rejection after output is not retried", afterOutput?.code === "PROVIDER_ERROR", JSON.stringify(afterOutput));

// An error without the marker is never retryable, whatever its text says.
const plainError = await bridgeFailure({
  type: "error", reason: "error",
  error: { role: "assistant", content: [], stopReason: "error", errorMessage: "10605 RESOURCE_LIMIT", usage: {} },
});
check("a plain error mentioning 10605 is not retried", plainError?.code === "PROVIDER_ERROR", JSON.stringify(plainError));

/* ---- the chat body ----------------------------------------------------- */

const model = {
  id: "Qwen3.8-Max", name: "Qwen3.8-Max", api: "qoder-api", provider: "qoder",
  baseUrl: "https://api3.qoder.sh/", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000, maxTokens: 32_768, reasoning: true,
};
const context = {
  messages: [
    { role: "system", content: [{ type: "text", text: "You are Qoder." }], timestamp: 1 },
    { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 2 },
  ],
};
const identity = { userID: "u1", email: "e@example.com", name: "n", machineID: "m" };
const body = buildQoderChatRequest({
  model, context, options: {}, providerMode: "global",
  modelConfig: { key: "dfmodel", is_reasoning: true }, identity,
}).body;

check("context_length is the tier this plugin budgets", body.parameters.context_length === 200_000, JSON.stringify(body.parameters));
check("preserve_thinking is not sent", !("preserve_thinking" in body.parameters), JSON.stringify(body.parameters));
check("tool_choice is absent when the host sends none", !("tool_choice" in body.parameters));
check("the dead code_language field is gone", !("code_language" in body));
check("the dead chat_prompt field is gone", !("chat_prompt" in body));
check("the dead image_urls field is gone", !("image_urls" in body));
check("the top-level system carries the folded prompt", body.system === "You are Qoder.", JSON.stringify(body.system));
check("the leading system message stays", body.messages[0].role === "system");
check("the body carries the run business", body.business.model_key === "dfmodel", JSON.stringify(body.business));
// qodercli posts a projection of the catalog entry, not the entry itself.
// A captured 1.1.106 request carries request_set_id === business.id, and the
// closing event repeats that same id, so the ledger can match the run.
// qodercli tags the conversation tail with a prompt-cache marker right before
// sending (its lAt()/gzA()); it never appears in the transformed history.
const tailParts = body.messages.at(-1)?.content;
check("the prompt tail carries the cache marker",
  Array.isArray(tailParts) && tailParts.at(-1)?.cache_control?.type === "ephemeral",
  JSON.stringify(tailParts)?.slice(0, 160));
check("array-shaped user content keeps qodercli's parts form",
  JSON.stringify(body.messages.at(-1)?.content) === JSON.stringify(body.messages.at(-1)?.contents),
  JSON.stringify(body.messages.at(-1))?.slice(0, 200));
check("business.id is the request_set_id",
  body.business.id === body.request_set_id, JSON.stringify([body.business.id, body.request_set_id]));
check("model_config has the client's shape",
  JSON.stringify(Object.keys(body.model_config).sort())
    === JSON.stringify(["api_key", "format", "is_reasoning", "is_vl", "key", "model", "source", "url"]),
  JSON.stringify(body.model_config));
check("model_config marks the model as non-vision by default", body.model_config.is_vl === false);
check("the global build identifies as qodercli", body.session_type === "qodercli", String(body.session_type));
const cnBody = buildQoderChatRequest({
  model: { ...model, provider: "qoder-cn" }, context, options: {}, providerMode: "cn",
  modelConfig: { key: "dfmodel", is_reasoning: true }, identity,
}).body;
check("the CN build identifies as qoderclicn", cnBody.session_type === "qoderclicn", String(cnBody.session_type));
// business.product stays "cli" in both builds: the CN bundle's `qoder_cli_cn`
// constant is its telemetry namespace, not the product it bills under.
check("both builds bill under cli", cnBody.business.product === "cli" && body.business.product === "cli",
  JSON.stringify([body.business.product, cnBody.business.product]));
check("model_config carries the client's empty transport fields",
  body.model_config.model === "" && body.model_config.api_key === "" && body.model_config.url === "" && body.model_config.format === "openai");

// A vision turn carries its parts under both `content` and `contents`, the
// shape qodercli's _5s() sends; text-only turns stay a bare string.
const vision = transformMessagesForQoder([
  {
    role: "user",
    content: [
      { type: "text", text: "what is this?" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ],
    timestamp: 0,
  },
]);
check("a user image message repeats its parts under contents",
  Array.isArray(vision[0].contents) && vision[0].contents === vision[0].content);
check("the image part is an image_url data URI",
  vision[0].contents.some((part) => part.type === "image_url" && part.image_url.url === "data:image/png;base64,AAAA"));
check("a text-only user message stays a bare string",
  transformMessagesForQoder([{ role: "user", content: "hello", timestamp: 0 }])[0].content === "hello");

// Redacted reasoning replays as qodercli's reasoning_item because there is no
// readable text to send; nothing else identifies the turn upstream.
const redacted = transformMessagesForQoder(
  [
    { role: "user", content: "go", timestamp: 0 },
    { role: "assistant", content: [{ type: "thinking", thinking: "", thinkingSignature: "enc-blob", redacted: true }], timestamp: 0 },
    { role: "user", content: "next", timestamp: 0 },
  ],
  "all",
);
check("redacted reasoning replays as reasoning_item",
  redacted[1].reasoning_item?.encrypted_content === "enc-blob", JSON.stringify(redacted[1]));
check("redacted reasoning keeps the assistant turn with a placeholder", redacted[1].content === " ");

const chosen = buildQoderChatRequest({
  model, context, options: { toolChoice: "none" }, providerMode: "global",
  modelConfig: { key: "dfmodel", is_reasoning: true }, identity,
}).body;
check("tool_choice is forwarded when the host asks", chosen.parameters.tool_choice === "none", JSON.stringify(chosen.parameters));

await rm(".protocol-smoke", { recursive: true, force: true });
await rm(".protocol-smoke-entry.ts", { force: true });
console.log(failures === 0 ? "protocol: OK" : `protocol: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
