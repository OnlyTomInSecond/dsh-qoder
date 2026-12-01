// Offline check of the wire contract: the chat body, the SSE rules, the run
// identity, and the run's closing event. No network, no DSH install.
//
// Each case is a field qodercli sends or a frame it tolerates, so a drift here
// means requests the official client makes would fail from this plugin.
import { build } from "esbuild";
import { rm } from "node:fs/promises";

// The protocol modules are TypeScript sources; bundle the two entry points the
// checks drive, then import the result.
await build({
  entryPoints: ["src/qoder/protocol/business.ts", "src/qoder/protocol/request-builder.ts",
    "src/qoder/protocol/run-state.ts", "src/qoder/protocol/sse.ts"],
  outdir: ".protocol-smoke",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "error",
  external: ["@deepseek-ai/schemastery"],
});

const { buildBusinessFinishEvent } = await import("../.protocol-smoke/business.js");
const { buildQoderChatRequest } = await import("../.protocol-smoke/request-builder.js");
const { clearQoderRunRegistry, getQoderRunIdentity, runTerminalStage } = await import("../.protocol-smoke/run-state.js");
const { decodeQoderSseData } = await import("../.protocol-smoke/sse.js");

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

const chosen = buildQoderChatRequest({
  model, context, options: { toolChoice: "none" }, providerMode: "global",
  modelConfig: { key: "dfmodel", is_reasoning: true }, identity,
}).body;
check("tool_choice is forwarded when the host asks", chosen.parameters.tool_choice === "none", JSON.stringify(chosen.parameters));

await rm(".protocol-smoke", { recursive: true, force: true });
console.log(failures === 0 ? "protocol: OK" : `protocol: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
