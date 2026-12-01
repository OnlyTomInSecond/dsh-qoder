export type QoderMode = "global" | "cn";

export interface QoderRegionConfig {
  mode: QoderMode;
  providerID: "qoder" | "qoder-cn";
  baseUrl: string;
  openApiUrl: string;
  deviceLoginUrl?: string;
  modelCacheFile: string;
  patEnvNames: readonly string[];
  userNameFallback: string;
  userEmailFallback: string;
}

const QODER_REGIONS: Record<QoderMode, QoderRegionConfig> = {
  global: {
    mode: "global",
    providerID: "qoder",
    baseUrl: "https://api3.qoder.sh/",
    openApiUrl: "https://openapi.qoder.sh",
    deviceLoginUrl: "https://qoder.com/device/selectAccounts",
    modelCacheFile: "qoder-models-cache.json",
    patEnvNames: ["QODER_API_KEY", "QODER_PERSONAL_ACCESS_TOKEN", "QODER_PAT"],
    userNameFallback: "Qoder User",
    userEmailFallback: "user@qoder.com",
  },
  cn: {
    mode: "cn",
    providerID: "qoder-cn",
    baseUrl: "https://gateway.qoder.com.cn/",
    openApiUrl: "https://openapi.qoder.com.cn",
    modelCacheFile: "qoder-cn-models-cache.json",
    patEnvNames: ["QODERCN_API_KEY", "QODERCN_PERSONAL_ACCESS_TOKEN", "QODERCN_PAT"],
    userNameFallback: "Qoder CN User",
    userEmailFallback: "user@qoder.com.cn",
  },
};

export const QODER_MODES: readonly QoderMode[] = ["global", "cn"];

export function getQoderRegionConfig(mode: QoderMode): QoderRegionConfig {
  return QODER_REGIONS[mode];
}

export function getQoderBaseUrl(mode: QoderMode): string {
  return getQoderRegionConfig(mode).baseUrl;
}

/** Map a pi provider id back to its region mode (inverse of `providerID`). */
export function getQoderModeForProvider(providerID: string): QoderMode {
  return providerID === QODER_REGIONS.cn.providerID ? "cn" : "global";
}

export function getQoderModelListURL(mode: QoderMode): string {
  return `${getQoderBaseUrl(mode)}algo/api/v2/model/list?Encode=1`;
}

export function getQoderChatURL(mode: QoderMode, baseUrl = getQoderBaseUrl(mode)): string {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(
    "algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1",
    base,
  ).toString();
}

export function getQoderExchangeURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/jobToken/exchange`;
}

export function getQoderUserInfoURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/userinfo`;
}

export function getQoderUsageURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v2/quota/usage`;
}

/**
 * qodercli's job-token refresh, the sibling of {@link getQoderExchangeURL}.
 *
 * Both secrets travel in the body and neither endpoint carries a bearer or a
 * COSY signature; the machine binding the pair was minted for is echoed back
 * with them. The previous target (`center/algo/api/v3/user/refresh_token`, a
 * bearer plus a camelCase `refreshToken`) is an older API surface the official
 * client no longer uses.
 */
export function getQoderJobRefreshURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/jobToken/refresh`;
}

export function getQoderDeviceLoginURL(codeChallenge: string, machineID: string, nonce: string): string {
  const baseUrl = getQoderRegionConfig("global").deviceLoginUrl;
  if (!baseUrl) throw new Error("Qoder browser login URL is not configured");
  return `${baseUrl}?challenge=${codeChallenge}&challenge_method=S256&machine_id=${machineID}&nonce=${nonce}`;
}

export function getQoderDevicePollURL(nonce: string, codeVerifier: string): string {
  const baseUrl = getQoderRegionConfig("global").openApiUrl;
  return `${baseUrl}/api/v1/deviceToken/poll?nonce=${encodeURIComponent(nonce)}&verifier=${encodeURIComponent(codeVerifier)}&challenge_method=S256`;
}
