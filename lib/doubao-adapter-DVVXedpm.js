import { G as DOUBAO_STREAM_IDLE_TIMEOUT_MS } from "./doubao-status-D0hlE00R.js";
import { Cr as enabledModelsOf, Mr as supportsImageInput, cr as DOUBAO_MAX_TOKENS, dr as DOUBAO_PROVIDER_DISPLAY_NAME, fr as DOUBAO_REASONING_LEVELS, ir as DOUBAO_CONTEXT_WINDOW, kr as levelIdOf, lr as DOUBAO_MODELS, ur as DOUBAO_PROVIDER } from "./doubao-store-Cj6zcPC3.js";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
//#region \0rolldown/runtime.js
var __defProp = Object.defineProperty;
var __exportAll = (all, no_symbols) => {
	let target = {};
	for (var name in all) __defProp(target, name, {
		get: all[name],
		enumerable: true
	});
	if (!no_symbols) __defProp(target, Symbol.toStringTag, { value: "Module" });
	return target;
};
//#endregion
//#region src/doubao-adapter.ts
/**
* The Doubao pi-ai provider, registered into the Harness LLM seam.
*
* Assembly follows the public `dsh-llm-pi-ai` extension points, as used by
* `dsh-connect-workbuddy`:
*
*   createProvider(...)  ->  a pi-ai Provider whose models all point at the
*                           loopback shim's OpenAI-shaped surface
*   PiAiAdapter          ->  the Harness-facing adapter built from a resolved
*                           provider profile
*
* The shim (not this file) owns the Doubao dialect and all inbound hardening;
* this module only decides what the picker shows and how failures are labelled.
*
* 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）
*   — pi-ai provider 的装配方式（createProvider + openAICompletionsApi +
*     inert auth plane + 用 shim 的进程内 secret 作为 apiKey）由该项目实现。
*
* @module dsh-connect-doubao-diy/adapter
*/
var doubao_adapter_exports = /* @__PURE__ */ __exportAll({
	DOUBAO_STREAM_IDLE_TIMEOUT_MS: () => DOUBAO_STREAM_IDLE_TIMEOUT_MS,
	createDoubaoAdapter: () => createDoubaoAdapter
});
/**
* Inert pi-ai auth plane.
*
* The Doubao route authenticates only through the shim's per-process shared
* secret (resolved as the OpenAI apiKey) plus the cookie jar the shim reads
* from the local profile. pi-ai's own credential lifecycle and ambient
* discovery must never manufacture a credential here.
*/
const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() {
			return [];
		},
		async modify() {
			throw new Error("dsh-connect-doubao-diy: the doubao route has no pi-ai credential lifecycle");
		},
		async delete() {}
	},
	authContext: {
		async env() {},
		async fileExists() {
			return false;
		}
	}
};
/** No per-token pricing is knowable for a subscription quota; report zero. */
const NO_COST = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0
};
/**
* Image-request budgets.
*
* The picture reaches the shim inline: DSH reads it through the attachment
* service, scales it under these caps, and hands it over as a base64 data URL
* that {@link uploadInboundImages} turns into a Doubao attachment. The values
* are the host's own defaults (`dsh-llm-pi-ai` 0.1.5-rc.2), which do not
* export them as constants, so they are restated here — the same route
* `dsh-connect-workbuddy` takes.
*
* They used to be zero, on the reasoning that this route "carries no images".
* That was true only while no model was declared image-capable: once one is,
* a zero budget makes DSH reject the picture before the shim ever sees it.
*/
const REQUEST_IMAGE_BUDGETS = {
	maxRequestImageBytes: 20971520,
	maxRequestImages: 50,
	imageOffloadCountQuantum: 10,
	requestImageBudgetCount: 20,
	maxImageBytes: 1048576,
	requestImagePixelBudget: 4194304,
	requestImageMaxBytes: 1048576
};
/**
* Thinking level map for an entry.
*
* The map is a TRANSLATION, not a passthrough: pi-ai spells levels OpenAI's way
* (`minimal`, `low`, `medium`, `high`) while Doubao publishes only 低 / 中 / 高.
* Doubao's own ids are sent as the values so the shim can hand them straight to
* `streamChat` without a second lookup — see `toDoubaoLevel` in the shim.
*
* Doubao has no "off": the weakest published level is 低, so `off` maps to it
* rather than to nothing. A model that declares no reasoning pins every level,
* so the picker cannot request thinking from a route that will not honour it.
*/
function thinkingLevelMap(info) {
	const levels = [
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max"
	];
	if (!info.reasoning) return Object.fromEntries([...levels, "off"].map((level) => [level, null]));
	const rungs = ladderOf(info);
	const weakest = levelIdOf(rungs[0]);
	const pick = (index) => {
		const rung = rungs[Math.min(index, rungs.length - 1)];
		return rung === void 0 ? weakest : levelIdOf(rung);
	};
	return {
		minimal: weakest,
		low: pick(0),
		medium: rungs.length >= 2 ? pick(1) : null,
		high: pick(rungs.length - 1),
		...rungs.length >= 4 ? { xhigh: pick(3) } : { xhigh: null },
		...rungs.length >= 5 ? { max: pick(4) } : { max: null },
		off: weakest
	};
}
/**
* The wire ordinals a model offers, weakest first.
*
* Falls back to the catalog-wide ladder for models whose source does not state
* one (the IndexedDB cache, and the static catalog itself).
*/
function ladderOf(info) {
	const declared = (info.reasoningOptions ?? []).map((option) => option.level).filter((level) => Number.isFinite(level));
	const rungs = declared.length > 0 ? declared : DOUBAO_REASONING_LEVELS.filter((level) => level.verified).map((level) => level.level);
	return [...new Set(rungs)];
}
/** Build one pi-ai model descriptor pointing at the loopback shim. */
function toPiModel(info, baseUrl, providerId) {
	const levels = thinkingLevelMap(info);
	return {
		id: info.id,
		name: info.name,
		api: "openai-completions",
		provider: providerId,
		baseUrl,
		input: supportsImageInput(info.id) ? ["text", "image"] : ["text"],
		cost: NO_COST,
		contextWindow: DOUBAO_CONTEXT_WINDOW,
		maxTokens: DOUBAO_MAX_TOKENS,
		reasoning: info.reasoning,
		thinkingLevelMap: levels,
		compat: { supportsReasoningEffort: info.reasoning }
	};
}
/**
* Assemble the adapter.
*
* Every model's `baseUrl` is re-resolved per read so the shim's ephemeral port
* applies from the first snapshot after startup.
*/
function createDoubaoAdapter(options) {
	const { shim } = options;
	const providerId = DOUBAO_PROVIDER;
	const providerName = DOUBAO_PROVIDER_DISPLAY_NAME;
	/**
	* Which catalog ids are currently in force, or undefined for "never
	* configured" (serve everything). An empty array is a real selection —
	* "the user ticked none" — and serves nothing. Updated by
	* {@link setEnabledModelIds} when the user saves a different checklist
	* selection.
	*/
	let enabledIds = options.enabledModelIds;
	let syncBaseUrl = shim.baseUrlSync();
	if (syncBaseUrl === void 0) shim.baseUrl().then((resolved) => {
		syncBaseUrl = resolved;
		profiles = /* @__PURE__ */ new Map([[providerId, profile]]);
		options.onBaseUrlReady?.();
	}).catch(() => {});
	/**
	* One-entry memo for the published model list.
	*
	* `getModels()` is called on every picker read and on every dispatch, and each
	* call used to rebuild a dozen `Model` objects. The inputs are cheap to
	* compare by identity: the address is a string, the selection is a string
	* join, and the catalog is the SAME array instance for as long as the
	* discovery memo holds (a new array means a refresh happened, which is exactly
	* when the list must rebuild).
	*/
	let modelCache;
	const buildModels = () => {
		const address = syncBaseUrl;
		if (address === void 0) return [];
		const baseUrl = `${address}/v1`;
		const catalog = (options.modelsProvider ?? (() => DOUBAO_MODELS))();
		const enabledKey = enabledIds === void 0 ? "" : enabledIds.join("\0");
		const cached = modelCache;
		if (cached !== void 0 && cached.address === address && cached.enabledKey === enabledKey && cached.catalog === catalog) return cached.models;
		const models = enabledModelsOf(enabledIds, catalog).map((info) => toPiModel(info, baseUrl, providerId));
		modelCache = {
			address,
			enabledKey,
			catalog,
			models
		};
		return models;
	};
	const provider = {
		...createProvider({
			id: providerId,
			name: providerName,
			auth: { apiKey: {
				name: "Doubao loopback shim secret",
				async resolve({ credential }) {
					const apiKey = credential?.key;
					return apiKey === void 0 || apiKey.length === 0 ? void 0 : {
						auth: { apiKey },
						source: "Doubao"
					};
				}
			} },
			models: buildModels(),
			api: openAICompletionsApi()
		}),
		getModels: () => buildModels()
	};
	const profile = {
		provider: providerId,
		displayName: providerName,
		streamIdleTimeoutMs: DOUBAO_STREAM_IDLE_TIMEOUT_MS,
		retryPolicy: resolveRetryPolicy(void 0, "dsh-connect-doubao-diy retryPolicy"),
		configuredMaxTokens: /* @__PURE__ */ new Map(),
		modelErrors: /* @__PURE__ */ new Map(),
		...REQUEST_IMAGE_BUDGETS,
		piProvider: provider
	};
	let profiles = /* @__PURE__ */ new Map([[providerId, profile]]);
	const { resolveAttachments } = options;
	return {
		adapter: new PiAiAdapter({
			profiles: () => profiles,
			auth: INERT_AUTH,
			resolveApiKey: async () => shim.token(),
			...resolveAttachments === void 0 ? {} : { resolveAttachments }
		}),
		invalidate: () => {
			syncBaseUrl ??= shim.baseUrlSync();
			profiles = /* @__PURE__ */ new Map([[providerId, profile]]);
		},
		setEnabledModelIds: (ids) => {
			enabledIds = ids;
			syncBaseUrl ??= shim.baseUrlSync();
			profiles = /* @__PURE__ */ new Map([[providerId, profile]]);
		}
	};
}
//#endregion
export { doubao_adapter_exports as n, createDoubaoAdapter as t };
