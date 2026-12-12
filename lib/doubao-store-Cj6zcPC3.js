import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, win32 } from "node:path";
import { homedir, hostname, tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import z from "@deepseek-ai/schemastery";
//#region src/doubao-catalog.ts
/**
* Doubao model catalog.
*
* Doubao DOES let the caller pick a model. The choice travels in the request
* body at TWO mirrored locations, and upstream ignores the request if only one
* is written:
*
*   option.model_config.model_item_key       ← numeric or slug
*   option.aggregate_params.model_item_key   ← same value, same body
*
* Every id below was read off a real request the desktop app sent, not inferred.
* They are NOT interchangeable with numbers that appear elsewhere in the body:
* `aggregate_params.mode_id` is also often "3", but it means the 对话/工作 mode
* switch, NOT the Turbo model. The two are named apart throughout this codebase
* precisely because the collision is easy to fall into.
*
* ⚠️ ENCODING IS MIXED. `seed-lite-7b` is a string slug; `3`, `5` and `9` are
* numeric enum values. They travel as JSON strings either way and MUST be
* forwarded verbatim — never parsed to a number, or the slug is lost.
*
* 推理强度 (reasoning effort) is a separate axis. It travels as
* `reasoning_effort` (mirrored like the model) and, redundantly, as
* `need_deep_think = 10000 + level` plus `ext.use_deep_think`. See
* {@link DOUBAO_REASONING_LEVELS} for which levels are verified.
*
* @module dsh-connect-doubao-diy/catalog
*/
/** Provider route id this bundle owns. */
const DOUBAO_PROVIDER = "doubao";
/** Shown in the DSH model picker. */
const DOUBAO_PROVIDER_DISPLAY_NAME = "豆包（Doubao）";
/**
* How much context a Doubao conversation holds, in tokens.
*
* 256,000 — carved from the server's own 300,000 so headroom survives.
*
* An earlier revision declared 128,000, on the theory that the request BODY
* bound the whole conversation. It does not. The body ceiling is 262,144
* UTF-8 bytes, re-measured 2026-12-08 (262,144 ASCII characters pass, 262,145
* fail; the answer is 710020202 "common invalid param", not a context-length
* error) — but that caps ONE request, not the thread, so it cannot bound a
* conversation whose history already lives server-side.
*
* A continuation turn sends only the delta (`continuationDelta`), so a long
* conversation keeps issuing small bodies and the 256,000-token budget stays
* the server's to enforce. The body ceiling therefore binds only the turns
* that DO resend everything: the first turn, an account switch, and the
* browser relay. Those are capped locally by `fitPromptToByteBudget`
* (`DOUBAO_PROMPT_BUDGET_BYTES`, 220,000 bytes) before leaving the process,
* so such a turn drops its oldest history instead of failing.
*
* The estimator prices whitespace at 0.25 tokens/char, i.e. at worst 4 UTF-8
* bytes per token. The host's default compaction trigger for window W and
* output reservation O is `min(W × 0.8, W − O − 65536)` = 182,272 tokens —
* well inside the server's 300,000. A much smaller window is unsafe in the
* other direction: at 64k the headroom alone (65,536) exceeds `W − O`, the
* compaction policy fails to resolve, and no automatic compaction runs at
* all, so history grows until the body wall rejects it.
*
* Declaring the full 300k would leave no room for the system prompt and the
* tool contract, which the server counts toward the same window but never
* itemises in the usage panel.
*
* `fitPromptToByteBudget` is the backstop whenever a full resend overflows.
*/
const DOUBAO_CONTEXT_WINDOW = 256e3;
/**
* Output ceiling, in tokens.
*
* Deliberately modest: the compaction trigger is `W − O − headroom`, so a
* large reservation here would shrink the usable input window for no gain —
* Doubao's subscription quota, not this number, is the real bound on replies.
*/
const DOUBAO_MAX_TOKENS = 8192;
/**
* `option.agent_mode` / `ext.agent_mode`.
*
* VERIFIED AGAINST A CDP-CAPTURED REQUEST (2026-10-22, 对话 mode):
*
*   agent_mode 2  →  普通对话
*   agent_mode 1  →  「工作任务」 (every turn is handed to `Agent-GeneralTask`)
*
* The previous revision of this constant said 1 for chat and carried a comment
* claiming work mode sends 2 — BOTH were backwards, and sending 1 is exactly
* what made every request from this plugin look like a work task.
*
* Task mode used to end in `710010702` because the executing runtime was the
* desktop app's CUA process. Since 0.4.1 the plugin answers the server's
* `tool_local` commands over HTTP instead, so task turns complete.
*/
const CHAT_AGENT_MODE = 2;
/** 「工作任务」 mode. Requires the `tool_local` responder — see `doubao-upstream.ts`. */
const TASK_AGENT_MODE = 1;
/**
* Which machine runs a 「工作任务」.
*
* Read off the desktop client's own enum (`ai-views` bundle, module 941658):
*
*   RuntimeType_Cloud_VM  = 1   → 「工作任务 · 云电脑」: ByteDance's VM executes
*   RuntimeType_Local_PC  = 2   → 「工作任务 · 本地电脑」: THIS machine executes
*
* The plugin uses 2 on purpose: the cloud VM's artefacts are unreachable from an
* external client, whereas the local runtime is this very machine — the same one
* the Harness already executes tools on.
*/
const TASK_RUNTIME_CLOUD_VM = 1;
const TASK_RUNTIME_LOCAL_PC = 2;
/**
* Sandbox authorisation level.
*
* `2` is what the client sends with its 「全部允许」 authorisation setting (read
* off the same captured task request). The cloud uses it to decide how freely it
* may plan file and command actions inside the declared workspace.
*/
const TASK_SANDBOX_AUTH_ALLOW_ALL = 2;
const DOUBAO_REASONING_LEVELS = [
	{
		id: "low",
		name: "低",
		level: 3,
		verified: true
	},
	{
		id: "mid",
		name: "中",
		level: 4,
		verified: true
	},
	{
		id: "high",
		name: "高",
		level: 5,
		verified: true
	},
	{
		id: "xhigh",
		name: "极高",
		level: 6,
		verified: false
	},
	{
		id: "max",
		name: "最高",
		level: 7,
		verified: false
	}
];
/** The level used when a request names none. Verified on the wire. */
const DEFAULT_REASONING_LEVEL_ID = "high";
/** Reasoning level for an id, falling back to the default. */
function findReasoningLevel(id) {
	const known = DOUBAO_REASONING_LEVELS.find((level) => level.id === id);
	if (known !== void 0) return known;
	if (id !== void 0 && /^\d{1,3}$/.test(id)) {
		const ordinal = Number(id);
		const named = DOUBAO_REASONING_LEVELS.find((level) => level.level === ordinal);
		if (named !== void 0) return named;
		return {
			id,
			name: String(ordinal),
			level: ordinal,
			verified: false
		};
	}
	return DOUBAO_REASONING_LEVELS.find((level) => level.id === DEFAULT_REASONING_LEVEL_ID);
}
/** The catalog entry for a wire ordinal, or undefined for one it does not know. */
function reasoningLevelOf(ordinal) {
	if (ordinal === void 0) return void 0;
	return DOUBAO_REASONING_LEVELS.find((level) => level.level === ordinal);
}
/**
* The wire spelling of an ordinal.
*
* `model_extra_params.reasoning_effort` for 2.1 Lite is a STRING in the captured
* request, and that string is the level's name-id, not its number. An ordinal
* with no catalog entry falls back to its own decimal form, so a level Doubao
* adds later still travels instead of snapping back to 高.
*/
function levelIdOf(ordinal) {
	return reasoningLevelOf(ordinal)?.id ?? String(ordinal);
}
/**
* `need_deep_think` / `ext.use_deep_think` — the 深度思考 switch.
*
* CDP-captured 2026-10-23, the same conversation sent with the switch OFF and ON:
*
*   off →  option.need_deep_think: 0   ext.use_deep_think: "0"
*   on  →  option.need_deep_think: 3   ext.use_deep_think: "3"
*
* `3` is what the switch sends — NOT `10000 + reasoning_effort`. That shape
* (10005 at 高) was this plugin's own invention, and sending it produced no
* thinking at all: every frame still carried `block_type: 10000` and the reply
* agent was `pc_general_nocot_agent` (no-CoT).
*
* The two axes are independent: effort still travels as `reasoning_effort`
* 3/4/5, while this flag only says whether the model may think before answering.
*/
const DEEP_THINK_OFF = 0;
const DEEP_THINK_ON = 3;
/** `need_deep_think` value for the switch state. */
function needDeepThinkValue(deepThink) {
	return deepThink ? 3 : 0;
}
/**
* Doubao's skill table, transcribed verbatim from the client bundle
* (`{FreeChat:0, SkillWrite:2, SkillImageGen:3, …}`), not inferred.
*
* `skill_id` is the decimal string of `skill_type`; the two are ALWAYS the same
* number, which is why a plain turn carries `{"skill_id":"0","skill_type":0}`.
* On the wire it is a JSON STRING inside `ext.input_skill`.
*
* There is no separate HTTP endpoint for text-to-image in the client — the only
* generation URL is `/creativity/canvas/exec`, which is the image EDITOR
* (cutout / outpaint / layer split). So a skill turn must go through
* `/chat/completion`, and it does: verified 2026-11-02, `skill_type: 3` returns
* real `rc_gen_image/*.jpeg` artefacts from Seedream 5.0.
*/
const DOUBAO_SKILLS = {
	freeChat: 0,
	write: 2,
	imageGen: 3,
	search: 4,
	translate: 5,
	read: 6,
	webpage: 7,
	deepSearch: 8,
	musicGen: 9,
	edu: 11,
	codeInterpreter: 13,
	codeAssistant: 16,
	videoGeneration: 17,
	aiPPT: 18
};
/** The `ext.input_skill` JSON string for a skill; undefined means plain chat. */
function inputSkillOf(skill) {
	if (skill === void 0 || skill === "freeChat") return void 0;
	const type = DOUBAO_SKILLS[skill];
	return JSON.stringify({
		skill_id: String(type),
		skill_type: type,
		variables: {}
	});
}
/**
* `block_type` of a creation (image-generation) block.
*
* Shape, from a captured stream:
*   content.creation_block.creations[] = {
*     type: 1,                       // 1 = image
*     id: "<task id>",
*     image: { key, status, image_ori{url,width,height}, image_preview{…}, image_thumb{…} }
*   }
*/
const CREATION_BLOCK_TYPE = 2074;
/**
* DSH-side alias for "generate an image".
*
* NOT a Doubao `model_item_key` — Doubao has no model by this name. Selecting it
* makes the shim send an ordinary chat turn with `input_skill: imageGen`, and
* Doubao answers with Seedream. Keeping it in the catalog is what puts 生图 in
* DSH's model picker without inventing a second UI.
*/
const DOUBAO_IMAGE_MODEL_ID = "image-gen";
/**
* IMAGEGEN_LABEL_OVERLAY: 生图版本名以插件根目录的 image-models.json 为准，
* 该文件由 doubao_imagemodels.py --sync 从服务端 get_item_conf 生成。
*/
function imageModelLabelFromOverlay() {
	try {
		const url = new URL("../image-models.json", import.meta.url);
		const parsed = JSON.parse(readFileSync(url, "utf8"));
		return typeof parsed.label === "string" && parsed.label !== "" ? parsed.label : void 0;
	} catch {
		return;
	}
}
const DOUBAO_IMAGE_MODEL_NAME = imageModelLabelFromOverlay() ?? "豆包 生图（Seedream 5.5）";
/** The chat model a skill turn rides on: the app's own default. */
const SKILL_CARRIER_MODEL_ID = "0";
/**
* The entries DSH may offer.
*
* WHY THESE ENTRIES. Doubao groups models by MODE, and the model list is per-mode:
*
*   对话       → 豆包 快速 (0), 豆包 2.1 Turbo·专家 (3)
*   工作任务   → 自动 (9), 2.1 Lite (seed-lite-7b), 2.1 Pro (5), Turbo (3)
*
* The 「工作任务」 group (`seed-lite-7b`, `5`, `9`) runs through `Agent-GeneralTask`
* (`mode_id: "3"`, `agent_mode: 1`) and requires Doubao's separate local runtime.
* The plugin satisfies that runtime's own bookkeeping (session dirs, board,
* trajectory log) locally and bridges the real filesystem commands it dispatches
* onto the DSH tools this request declared, so DSH executes them under the
* session's permissions. Unmappable operations fail explicitly instead of being
* reported complete.
*
* MEASURED, 2026-10-22: `model_item_key` is forwarded verbatim (the server stores
* it on the message), but in 对话 mode it does NOT change what answers —
* 0 / 3 / 5 / seed-lite-7b AND a deliberately bogus key all returned answers of
* indistinguishable length and latency (12.3–14.0 s). So this list is honest
* about what the PICKER can offer; it does not claim per-key routing.
*
* 「豆包 快速」 leads because it is the app's own chat-mode default, so an
* unconfigured install reproduces the app rather than something that merely
* happens to work.
*/
const DOUBAO_MODELS = [
	{
		id: "0",
		name: "豆包 快速",
		reasoning: false
	},
	{
		id: "3",
		name: "豆包 2.1 Turbo",
		badge: "专家",
		reasoning: true
	},
	{
		id: "seed-lite-7b",
		name: "豆包 2.1 Lite",
		badge: "工作任务",
		reasoning: true,
		taskMode: true
	},
	{
		id: "5",
		name: "豆包 2.1 Pro",
		badge: "工作任务",
		reasoning: true,
		taskMode: true
	},
	{
		id: "9",
		name: "自动",
		badge: "工作任务",
		reasoning: true,
		taskMode: true
	},
	{
		id: DOUBAO_IMAGE_MODEL_ID,
		name: DOUBAO_IMAGE_MODEL_NAME,
		reasoning: true
	}
];
/** True when `id` is a 「工作任务」-mode model (`seed-lite-7b`, `5`, `9`). */
function isTaskModel(id) {
	if (id === void 0) return false;
	if (id === "person-glm-5-4") return true;
	return DOUBAO_MODELS.some((model) => model.id === id && model.taskMode === true);
}
/**
* Entries that exist in the desktop app but are deliberately NOT offered here.
*
* Kept as data rather than a comment so the README and any future UI can state
* the reason from one place — and so re-adding one is a deliberate act that has
* to confront this note.
*/
const DOUBAO_UNAVAILABLE_MODELS = [{
	id: "4",
	name: "豆包 2.1 Turbo（即将下线）",
	reason: "客户端已用「即将下线」标注，不引导用户选择"
}];
/**
* The model used when a request names none.
*
* 「豆包 快速」 is the app's own chat-mode default — `menuConfV2`'s
* `default_select_mode_map.chat` points at it — so leaving it unnamed here
* reproduces what the desktop app would have done. Spelled out rather than
* taken from `DOUBAO_MODELS[0]`, so reordering the list cannot silently change
* which model an unconfigured session gets.
*/
const DOUBAO_DEFAULT_MODEL_ID = "0";
/**
* Catalog entry for a model id, falling back to {@link DOUBAO_DEFAULT_MODEL_ID}.
*
* An id the catalog does not know resolves to the default rather than throwing:
* a stale id in a saved session should degrade to a working model, not break
* the request. `describeRequestedModel` in the shim is what surfaces the miss.
*/
function findDoubaoModel(id, discovered) {
	if (id === void 0) return DOUBAO_MODELS.find((model) => model.id === "0");
	const known = DOUBAO_MODELS.find((model) => model.id === id);
	if (known !== void 0) return known;
	const live = discovered?.find((model) => model.id === id);
	if (live !== void 0) return {
		...live,
		id
	};
	return {
		id,
		name: id,
		reasoning: true
	};
}
/** All Doubao routes accept attachments here. Interpretation is decided upstream. */
function supportsImageInput(id) {
	return typeof id === "string" && id.trim().length > 0;
}
/** True when the key is a catalog entry this release knows by name. */
function isKnownModelId(id) {
	return id !== void 0 && DOUBAO_MODELS.some((model) => model.id === id);
}
/**
* Model ids measured to never think, whatever the 深度思考 switch says.
*
* 「豆包 快速」 is served by a no-CoT agent: with the switch ON and effort 高 the
* reply still came back `thinking: false` and the frames carried no 10040
* container, while the identical request on 2.1 Pro flipped to `thinking: true`.
* Discovered catalogs come from the client's own menu dump, which marks every
* entry as reasoning-capable, so this set has to be applied AFTER discovery —
* otherwise the picker would keep advertising a control that does nothing.
*/
const NO_THINKING_MODEL_IDS = /* @__PURE__ */ new Set(["0"]);
/** Whether a model can think, by measurement rather than by menu declaration. */
function supportsReasoning(id) {
	return !NO_THINKING_MODEL_IDS.has(id);
}
/**
* Publish the catalog as pi-ai model descriptors.
*
* `models` defaults to the static list but is normally the DISCOVERED one — the
* caller passes whatever the client cache currently reports, so a model Doubao
* ships appears without a plugin release.
*/
function discoverDoubaoModels(models = DOUBAO_MODELS) {
	return models.map((model) => ({
		id: model.id,
		name: model.badge === void 0 ? model.name : `${model.name} · ${model.badge}`,
		contextWindow: DOUBAO_CONTEXT_WINDOW,
		maxTokens: DOUBAO_MAX_TOKENS,
		inputModalities: supportsImageInput(model.id) ? ["text", "image"] : ["text"],
		reasoning: model.reasoning
	}));
}
/**
* Narrow the catalog to the ids the user has ticked.
*
* Selecting an entry now genuinely selects a model, so this is a real
* restriction — but it still only decides WHICH ENTRIES APPEAR IN DSH's MODEL
* PICKER; the per-request choice is made by the DSH session, not here.
*
* `undefined` means "never configured" and serves the whole catalog, so a
* first-run install shows its models. A saved list — including the empty one,
* which is a user who deliberately ticked nothing — is honoured VERBATIM:
* only ticked ids survive, and ids that no longer exist are dropped.
*
* The tick list is AUTHORITATIVE, including for ids the static catalog below has
* never heard of. It used to keep every UNKNOWN id unconditionally, on the theory
* that a newly shipped Doubao model must not be invisible until the user re-saved;
* the effect was the reverse, because discovery returns the real menu and seven of
* its ids are not in the static list. Those seven were immune to their own checkbox:
* the settings page showed them unticked while the picker went on offering them.
*
* A newly shipped model is not hidden by this: the card seeds its draft from the
* catalog it just read, so an id nobody has seen before arrives TICKED and only
* disappears if the user unticks it deliberately — which is the point of a checkbox.
*/
function enabledModelsOf(enabledIds, models = DOUBAO_MODELS) {
	if (enabledIds === void 0) return [...models];
	const wanted = new Set(enabledIds);
	return models.filter((model) => wanted.has(model.id));
}
function doubaoCatalogEntries(models = DOUBAO_MODELS) {
	return models.map((model) => ({
		id: model.id,
		name: model.name,
		badge: model.badge ?? null,
		rate: model.rate ?? null,
		reasoningLevels: model.reasoning ? model.reasoningOptions !== void 0 && model.reasoningOptions.length > 0 ? model.reasoningOptions.map((option) => ({
			id: levelIdOf(option.level),
			name: option.name,
			level: option.level,
			verified: reasoningLevelOf(option.level)?.verified ?? false
		})) : DOUBAO_REASONING_LEVELS.filter((level) => level.verified).map((level) => ({
			id: level.id,
			name: level.name,
			level: level.level,
			verified: level.verified
		})) : []
	}));
}
//#endregion
//#region src/doubao-profile.ts
/**
* Where the Doubao app keeps its Chromium profile.
*
* The app installs wherever the user wants (`E:\Doubao` is normal), but its
* profile normally lands under `%LOCALAPPDATA%\Doubao\User Data`. Plenty of
* people move it — the installer offers a "data directory" choice, and some
* move it after the fact to keep C: small. A hardcoded `AppData` path then
* fails with "profile not found" on an otherwise perfectly working install.
*
* Strategies, most explicit first:
*
*   0. the directory the user picked in the settings card — stored in this
*      plugin's own settings file and applied through {@link setProfileOverride}
*   1. `DSH_DOUBAO_PROFILE`  — escape hatch, for scripted setups.
*   2. AppData candidates    — the default layout, and free (four `existsSync`)
*   3. process command line  — `Doubao.exe --user-data-dir=…`, authoritative
*                              but costs a `powershell.exe` (≈0.8 s), so it is
*                              only consulted once the cheap paths miss
*   4. bounded scan          — depth-4 walk of every fixed drive for a
*                              `User Data\Default\Network\Cookies`, time-boxed
*
* Order is cheapest-first rather than strongest-first on purpose: the common
* case must not pay 0.8 s on every cold start.
*
* The result is a LIST, not a single path, because a stale leftover profile can
* shadow the live one — someone who copied rather than moved leaves an empty
* jar in AppData. `loadDoubaoCredentials` walks the list and keeps the first
* profile that actually decrypts into a usable session.
*
* @module dsh-connect-doubao-diy/profile
*/
/**
* The home directory this plugin resolves its own paths against.
*
* `os.homedir()` settles the environment once per thread on Windows, so a caller
* that redirects HOME / USERPROFILE (a test, or a wrapper sandboxing the host)
* keeps getting the ORIGINAL home: a sealed session would be written and read in
* two different places. Reading the environment here keeps that redirect working
* on every platform and falls back to the cached value when neither is set.
*/
function homeDir() {
	const fromEnv = process.env.USERPROFILE ?? process.env.HOME;
	return fromEnv !== void 0 && fromEnv !== "" ? fromEnv : homedir();
}
/** Env var a user can set to point at their profile (the folder holding `Default`). */
const PROFILE_ENV = "DSH_DOUBAO_PROFILE";
/**
* The directory the user picked in the settings card, if any.
*
* Module-level because the card's choice has to reach every caller of
* `loadDoubaoCredentials` (quota, shim, upstream) without threading a parameter
* through four layers. `apply` seeds it once at startup from the settings file
* and re-seeds it whenever the card saves a new path.
*/
let manualOverride;
/**
* Memoized result of the default (no-injected-deps) probe.
*
* Discovery is not free on Windows: step 3 shells out to `Get-CimInstance` for
* every call, and `buildGeneralTaskParam` asks for the workspace on every task
* turn — so a chat that should stream its first token within milliseconds paid
* a blocking PowerShell spawn (≈0.8 s warm, seconds on a cold machine, with an
* 8 s ceiling) before the request was even built.
*
* The answer cannot change under a running process: the install directory is
* fixed, and a client started later would only add a `process` source that
* cannot outrank the ones already found. The key carries the three inputs that
* CAN change from outside — platform, the settings-card override, and
* `DSH_DOUBAO_PROFILE` — and {@link setProfileOverride} drops the entry as well.
*
* Only the production path is memoized. Every test injects deps, and an injected
* probe must keep recomputing, so a caller that passes any dep skips the cache.
*/
let probeCache;
/**
* Point the resolver at a user-chosen directory.
*
* Call with `undefined` to go back to automatic detection. Invalid paths are
* ignored here rather than stored, so a folder that was later deleted or
* renamed falls back to detection instead of breaking sign-in outright.
*/
function setProfileOverride(raw) {
	if (raw === void 0) {
		manualOverride = void 0;
		probeCache = void 0;
		return;
	}
	manualOverride = resolveUserProvided(raw);
	probeCache = void 0;
}
/** The active override after validation, or `undefined`. */
function currentProfileOverride() {
	return manualOverride;
}
/**
* A directory is a profile only if the Chromium data is really there.
*
* Two spellings, because Chromium moved the cookie jar and not every platform
* build has caught up the same way: Windows keeps it at `Default/Network/
* Cookies`, while the macOS Doubao build ships `Default/Cookies` and no
* `Network` folder at all. `Default/Preferences` is the last-resort marker.
*/
function looksLikeProfile(dir) {
	return existsSync(join(dir, "Default", "Network", "Cookies")) || existsSync(join(dir, "Default", "Cookies")) || existsSync(join(dir, "Default", "Preferences"));
}
/**
* Resolve one user-supplied path.
*
* Accepts either the `User Data` directory itself or its parent (`E:\Doubao`),
* because both are reasonable readings of "where my data is".
*/
function resolveUserProvided(raw) {
	const trimmed = raw.trim().replace(/^"|"$/g, "");
	if (trimmed === "") return void 0;
	if (looksLikeProfile(trimmed)) return trimmed;
	const nested = join(trimmed, "User Data");
	if (looksLikeProfile(nested)) return nested;
}
/**
* Pull `--user-data-dir=` out of one command line.
*
* The argument arrives in two shapes and both occur in real Doubao output:
*
*   --user-data-dir=C:\path\to\User Data        (cut at whitespace)
*   "--user-data-dir=C:\path with space"        (quoted as a whole)
*
* An empty value is treated as absent: `--user-data-dir=""` means "use the
* Chromium default", not "the current directory".
*/
function extractUserDataDir(commandLine) {
	const at = commandLine.indexOf("--user-data-dir=");
	if (at < 0) return void 0;
	const start = at + 16;
	let value;
	if (commandLine[start] === "\"") {
		const end = commandLine.indexOf("\"", start + 1);
		if (end < 0) return void 0;
		value = commandLine.slice(start + 1, end);
	} else if (commandLine[at - 1] === "\"") {
		const end = commandLine.indexOf("\"", start);
		if (end < 0) return void 0;
		value = commandLine.slice(start, end);
	} else {
		const end = commandLine.indexOf(" ", start);
		value = end < 0 ? commandLine.slice(start) : commandLine.slice(start, end);
	}
	const cleaned = value.trim();
	return cleaned === "" ? void 0 : cleaned;
}
/**
* Read the live client's `--user-data-dir`, if the client is running.
*
* `Get-CimInstance` rather than `Get-Process`: the latter only exposes
* `CommandLine` on PowerShell 7, and Windows still ships 5.1.
*/
function probeProcessCommandLines() {
	const script = "Get-CimInstance Win32_Process -Filter \"Name='Doubao.exe'\" | ForEach-Object { $_.CommandLine }";
	try {
		const result = spawnSync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			script
		], {
			encoding: "utf8",
			timeout: 8e3,
			windowsHide: true
		});
		if (result.status !== 0 || typeof result.stdout !== "string") return [];
		return result.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
	} catch {
		return [];
	}
}
/** Default AppData candidates: the documented layout, plus every user profile. */
function defaultAppDataBases(env) {
	const candidates = [env.LOCALAPPDATA, env.APPDATA].filter((entry) => typeof entry === "string" && entry !== "").map((base) => join(base, "Doubao", "User Data"));
	if (process.platform !== "win32") candidates.push(join(homeDir(), "Library", "Application Support", "Doubao"));
	const usersRoot = "C:\\Users";
	if (existsSync(usersRoot)) try {
		for (const user of readdirSync(usersRoot)) candidates.push(join(usersRoot, user, "AppData", "Local", "Doubao", "User Data"));
	} catch {}
	return candidates;
}
/** Directories that never contain a Doubao profile and are expensive to walk. */
const SCAN_SKIP = /* @__PURE__ */ new Set([
	"windows",
	"windows.old",
	"$recycle.bin",
	"system volume information",
	"node_modules",
	".git",
	"programdata",
	"recovery",
	"perflogs",
	"msocache"
]);
/** Every existing fixed-drive root, `C:\` style. */
function defaultScanRoots() {
	const roots = [];
	for (let code = 65; code <= 90; code += 1) {
		const root = `${String.fromCharCode(code)}:\\`;
		if (existsSync(root)) roots.push(root);
	}
	return roots;
}
/**
* Bounded breadth-first search for a `User Data\Default\Network\Cookies`.
*
* Depth 4 covers `D:\Doubao\User Data` (2) and `D:\Apps\Doubao\User Data` (3)
* with slack, and a directory-name check keeps it from examining every file.
* The clock check runs per directory so a sprawling D: cannot stall startup.
*/
function scanForProfiles(roots, budgetMs, now) {
	const deadline = now() + budgetMs;
	const found = [];
	const seen = /* @__PURE__ */ new Set();
	const queue = roots.map((root) => ({
		dir: root,
		depth: 0
	}));
	while (queue.length > 0) {
		if (now() > deadline) break;
		const item = queue.shift();
		if (item === void 0) break;
		let entries;
		try {
			entries = readdirSync(item.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const name = entry.name.toLowerCase();
			if (SCAN_SKIP.has(name)) continue;
			const child = join(item.dir, entry.name);
			const key = child.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			if (looksLikeProfile(child)) {
				found.push({
					dir: child,
					source: "scan"
				});
				continue;
			}
			if (item.depth + 1 < 4) queue.push({
				dir: child,
				depth: item.depth + 1
			});
		}
	}
	return found;
}
/**
* Every plausible profile, best first.
*
* Deduplicated case-insensitively (Windows paths are case-insensitive, and the
* process probe and scan can easily report the same directory). A later source
* never overrides an earlier one, so `env` always wins.
*/
function listDoubaoProfiles(deps = {}) {
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	const cacheKey = Object.keys(deps).length > 0 ? void 0 : `${platform}\u0000${manualOverride ?? ""}\u0000${env["DSH_DOUBAO_PROFILE"] ?? ""}`;
	if (cacheKey !== void 0 && probeCache !== void 0 && probeCache.key === cacheKey) return [...probeCache.profiles];
	if (platform !== "win32" && platform !== "darwin") return [];
	const now = deps.now ?? Date.now;
	const out = [];
	const seen = /* @__PURE__ */ new Set();
	const push = (dir, source) => {
		if (dir === void 0) return;
		const key = dir.toLowerCase().replace(/[\\/]+$/, "");
		if (seen.has(key)) return;
		seen.add(key);
		out.push({
			dir,
			source
		});
	};
	const manual = deps.manual ?? manualOverride;
	if (manual !== void 0) push(resolveUserProvided(manual), "manual");
	const override = env[PROFILE_ENV];
	if (typeof override === "string") push(resolveUserProvided(override), "env");
	for (const base of deps.appDataBases ?? defaultAppDataBases(env)) if (looksLikeProfile(base)) push(base, "appdata");
	if (platform === "win32") {
		const lines = deps.processCommandLines ? deps.processCommandLines() : probeProcessCommandLines();
		for (const line of lines) {
			const dir = extractUserDataDir(line);
			if (dir !== void 0 && looksLikeProfile(dir)) push(dir, "process");
		}
	}
	if (out.length === 0 && platform === "win32") {
		const roots = deps.scanRoots ?? defaultScanRoots();
		for (const hit of scanForProfiles(roots, deps.scanBudgetMs ?? 1500, now)) push(hit.dir, hit.source);
	}
	if (cacheKey !== void 0) probeCache = {
		key: cacheKey,
		profiles: [...out]
	};
	return out;
}
/** Best guess for the profile directory, or `undefined`. */
function findDoubaoUserDataDir(deps = {}) {
	return listDoubaoProfiles(deps)[0]?.dir;
}
/** Where the profile was found and how — what `doctor` prints. */
function describeProfileLocation(deps = {}) {
	const profile = listDoubaoProfiles(deps)[0];
	return profile === void 0 ? "<not found>" : `${profile.dir} (via ${profile.source})`;
}
//#endregion
//#region src/doubao-auth.ts
/**
* Doubao credentials — the sealed browser session and its platform sealing helpers.
*
* WHY THERE IS ONLY ONE SOURCE
*
* This module used to decrypt the desktop client's cookie jar: read the DPAPI
* master key out of `<User Data>\Local State`, open
* `<User Data>\Default\Network\Cookies` as SQLite, AES-GCM each `v10` value and
* strip Chrome's host-binding prefix. It was removed, not merely deprecated,
* because of a defect that no amount of care could fix from outside the app:
*
*   the client holds `Default\Network\Cookies` with an EXCLUSIVE lock while it
*   runs, and this plugin exists precisely for an account whose app IS running.
*   So the live read failed in the normal case, the code fell back to a 12-hour
*   sealed copy, and once the server rotated the session every request was
*   rejected upstream — with a local state that still looked "signed in", and
*   therefore no local explanation for the user.
*
* The browser sign-in in `./doubao-auth-browser.ts` has neither of those
* failure modes: it captures the cookies over CDP from a throwaway Chromium
* profile, so there is no lock to lose, and what this module seals is exactly
* what was just captured, so there is no stale copy to prefer. One source also
* means one account: no fallback can silently serve whoever else happened to be
* signed in somewhere on this machine.
*
* SECURITY: cookie values live in this process's memory and in one file that is
* sealed before it touches disk — Windows DPAPI (current-user scope) on win32,
* AES-256-GCM with a local 0600 key file elsewhere. Nothing here is logged, and
* nothing leaves except the outbound request's `Cookie:` header.
*
* @module dsh-connect-doubao-diy/auth
*/
/**
* How long a loaded session stays in the process cache.
*
* Not a security boundary: unsealing costs a child process on Windows (DPAPI), and
* every upstream call wants the header, so the cache is what keeps a chat turn
* from spawning one process per request. Doubao rotates its own cookies
* server-side; the first rejected request is the accurate expiry signal.
*/
const CREDENTIAL_TTL_MS$1 = 6e5;
/**
* Core cookie names Doubao actually requires to authenticate an account.
*
* `browserLogin()` still waits briefly for the full 9-cookie jar below so
* anti-bot and expiry cookies (`sid_guard`, `ttwid`, `s_v_web_id`, ...) are
* captured whenever issued, while `loadBrowserCredentials()` will not discard an
* otherwise working session merely because an auxiliary tracking cookie was
* blocked or delayed on a user's machine.
*/
const CORE_AUTH_COOKIE_NAMES = [
	"sessionid",
	"sessionid_ss",
	"sid_tt",
	"uid_tt"
];
/**
* Full cookie set Doubao's web/client stack normally sets.
* Verified in M1/M2: this exact set authenticated while the app was closed.
*/
const REQUIRED_COOKIE_NAMES = [
	"sessionid",
	"sessionid_ss",
	"sid_tt",
	"sid_guard",
	"uid_tt",
	"ttwid",
	"odin_tt",
	"passport_csrf_token",
	"s_v_web_id"
];
/**
* Absolute path to Windows PowerShell, or the bare name as a last resort.
*
* Resolving through PATH means a planted `powershell.exe` earlier in the search
* order receives this call's input on stdin — which is a session cookie or the
* DPAPI master key. The system copy lives at a fixed location, so ask for it.
*/
function powershellPath() {
	const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
	const direct = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	return existsSync(direct) ? direct : "powershell.exe";
}
/**
* The environment handed to the DPAPI helper.
*
* An explicit allow-list rather than a spread of the host environment: that
* environment carries every API key this DSH install has, and none of them has
* any business in a process whose only job is one crypt32 call.
*/
function dpapiChildEnv() {
	const env = {};
	for (const name of [
		"SystemRoot",
		"windir",
		"SystemDrive",
		"ComSpec",
		"PATH",
		"PATHEXT",
		"TEMP",
		"TMP",
		"USERPROFILE",
		"APPDATA",
		"LOCALAPPDATA",
		"HOMEDRIVE",
		"HOMEPATH",
		"OS",
		"PROCESSOR_ARCHITECTURE"
	]) {
		const value = process.env[name];
		if (value !== void 0) env[name] = value;
	}
	if (env.SystemRoot === void 0 && env.windir !== void 0) env.SystemRoot = env.windir;
	return env;
}
const DPAPI_OK_PREFIX = "DSH_DPAPI_OK:";
const BASE64_OUTPUT = /^[A-Za-z0-9+/]+={0,2}$/;
var DpapiBlobRejectedError = class extends Error {
	constructor() {
		super("Windows DPAPI rejected the blob (CryptUnprotectData returned false)");
	}
};
function parseDpapiStdout(result) {
	if (result.error !== void 0) throw new Error(`Windows DPAPI helper failed to start: ${result.error.message}`);
	const stdout = result.stdout ?? "";
	if (stdout.trim() === "") {
		const stderr = result.stderr ?? "";
		throw new Error(`Windows DPAPI helper produced no output (status=${result.status}, stdout=${JSON.stringify(stdout.slice(0, 120))}, stderr=${JSON.stringify(stderr.slice(-400))})`);
	}
	for (const line of stdout.split(/\r?\n/).reverse()) {
		const candidate = line.trim();
		if (!candidate || candidate.startsWith("#") || candidate.startsWith("<")) continue;
		if (candidate === "DPAPI_CALL_FAILED") throw new DpapiBlobRejectedError();
		const payload = candidate.startsWith(DPAPI_OK_PREFIX) ? candidate.slice(13) : candidate;
		if (!BASE64_OUTPUT.test(payload) || payload.length % 4 !== 0) continue;
		const decoded = Buffer.from(payload, "base64");
		if (decoded.length > 0) return decoded;
	}
	const stderr = result.stderr ?? "";
	throw new Error(`DPAPI helper returned no usable output (status=${result.status}, stderr=${JSON.stringify(stderr.slice(-300))})`);
}
/**
* Primary DPAPI path using the signed built-in .NET `System.Security` assembly
* via `-EncodedCommand`: avoids `csc.exe` runtime compilation and temp `.ps1`
* files, which antivirus / ConstrainedLanguage / AllSigned GPOs often block.
*/
function dpapiCallProtectedData(mode, blob) {
	const ps = [
		"$ErrorActionPreference = 'Stop'",
		"$ProgressPreference = 'SilentlyContinue'",
		"Add-Type -AssemblyName System.Security",
		"$in = [Console]::In.ReadToEnd()",
		"$bytes = [System.Convert]::FromBase64String($in.Trim())",
		"$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
		"try {",
		`  $out = [System.Security.Cryptography.ProtectedData]::${mode === "protect" ? "Protect" : "Unprotect"}($bytes, $null, $scope)`,
		"} catch [System.Security.Cryptography.CryptographicException] {",
		"  [Console]::Out.Write('DPAPI_CALL_FAILED')",
		"  exit 3",
		"}",
		`[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`
	].join("\r\n");
	const encoded = Buffer.from(ps, "utf16le").toString("base64");
	return parseDpapiStdout(spawnSync(powershellPath(), [
		"-NoProfile",
		"-NonInteractive",
		"-EncodedCommand",
		encoded
	], {
		encoding: "utf8",
		maxBuffer: 1 << 24,
		windowsHide: true,
		input: blob.toString("base64"),
		env: dpapiChildEnv()
	}));
}
/**
* Fallback DPAPI path calling `crypt32.dll` directly via P/Invoke in a temp script.
* Used only if `System.Security.Cryptography.ProtectedData` could not be loaded.
*/
function dpapiCallNative(mode, blob) {
	const script = [
		"param([string]$Mode = \"unprotect\")",
		"$ErrorActionPreference = 'Stop'",
		"$ProgressPreference = \"SilentlyContinue\"",
		"$cs = 'using System; using System.Runtime.InteropServices; [StructLayout(LayoutKind.Sequential)] public struct DshDataBlob { public int cbData; public IntPtr pbData; } public static class DshCrypt { [DllImport(\"crypt32.dll\", SetLastError = true)] public static extern bool CryptUnprotectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); [DllImport(\"crypt32.dll\", SetLastError = true)] public static extern bool CryptProtectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); }'",
		"Add-Type -TypeDefinition $cs",
		"$in = [Console]::In.ReadToEnd()",
		"$bytes = [System.Convert]::FromBase64String($in.Trim())",
		"$len = [int]$bytes.Length",
		"$mem = [Runtime.InteropServices.Marshal]::AllocHGlobal($len)",
		"[Runtime.InteropServices.Marshal]::Copy($bytes, 0, $mem, $len)",
		"$inBlob = New-Object DshDataBlob",
		"$inBlob.cbData = $len",
		"$inBlob.pbData = $mem",
		"$outBlob = New-Object DshDataBlob",
		"if ($Mode -eq 'protect') {",
		"  $ok = [DshCrypt]::CryptProtectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)",
		"} else {",
		"  $ok = [DshCrypt]::CryptUnprotectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)",
		"}",
		"if (-not $ok) { [Console]::Out.Write('DPAPI_CALL_FAILED'); exit 3 }",
		"$res = New-Object byte[] $outBlob.cbData",
		"[Runtime.InteropServices.Marshal]::Copy($outBlob.pbData, $res, 0, $outBlob.cbData)",
		`[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($res))`,
		""
	].join("\r\n");
	const scratch = mkdtempSync(join(tmpdir(), "dsh-doubao-dpapi-"));
	const scriptPath = join(scratch, "unprotect.ps1");
	try {
		writeFileSync(scriptPath, script, "utf8");
		return parseDpapiStdout(spawnSync(powershellPath(), [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-File",
			scriptPath,
			mode
		], {
			encoding: "utf8",
			maxBuffer: 1 << 24,
			windowsHide: true,
			input: blob.toString("base64"),
			env: dpapiChildEnv()
		}));
	} finally {
		rmSync(scratch, {
			recursive: true,
			force: true
		});
	}
}
/**
* Call CryptProtectData / CryptUnprotectData via a short-lived PowerShell child.
*
* Node has no built-in DPAPI binding and the plugin must not pull in a native
* addon, so we shell out to the Windows Data Protection API. The payload travels
* over stdin and stdout and never touches disk.
*/
function dpapiCall(mode, blob) {
	try {
		return dpapiCallProtectedData(mode, blob);
	} catch (error) {
		if (error instanceof DpapiBlobRejectedError) throw error;
		return dpapiCallNative(mode, blob);
	}
}
/**
* Why one child for many blobs.
*
* Almost none of a DPAPI call's cost is crypt32: it is PowerShell starting,
* loading `System.Security` and JIT-compiling the call site. Measured on a cold
* Windows runner that is ~20 s per spawn, and ~0.8 s on a warm desktop — paid
* once per account on every path that reads a whole roster. A pool of five
* accounts therefore stalled a chat turn's first token for five spawns, each
* blocking the event loop because `spawnSync` gives it no chance to breathe.
*
* Batching does not weaken anything the single path does. The payload still
* travels on stdin, the environment is still the same allow-list, and PowerShell
* is still resolved by absolute path; one process simply handles N lines instead
* of one. Anything unexpected about the batch answer — a helper that would not
* start, a script error, a reply count that does not match the request — falls
* back to the per-blob path, so the worst case is exactly the old behaviour.
*/
const DPAPI_ITEM_OK_PREFIX = "DSH_DPAPI_ITEM_OK:";
const DPAPI_ITEM_FAIL = "DSH_DPAPI_ITEM_FAIL";
function dpapiBatchProtectedData(mode, blobs) {
	const ps = [
		"$ErrorActionPreference = 'Stop'",
		"$ProgressPreference = 'SilentlyContinue'",
		"Add-Type -AssemblyName System.Security",
		"$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
		"$lines = [Console]::In.ReadToEnd() -split \"`r?`n\"",
		"foreach ($line in $lines) {",
		"  $item = $line.Trim()",
		"  if ($item -eq '') { continue }",
		"  try {",
		"    $bytes = [System.Convert]::FromBase64String($item)",
		`    $out = [System.Security.Cryptography.ProtectedData]::${mode === "protect" ? "Protect" : "Unprotect"}($bytes, $null, $scope)`,
		`    [Console]::Out.WriteLine('${DPAPI_ITEM_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`,
		"  } catch {",
		`    [Console]::Out.WriteLine('${DPAPI_ITEM_FAIL}')`,
		"  }",
		"}"
	].join("\r\n");
	const encoded = Buffer.from(ps, "utf16le").toString("base64");
	return parseDpapiBatchStdout(spawnSync(powershellPath(), [
		"-NoProfile",
		"-NonInteractive",
		"-EncodedCommand",
		encoded
	], {
		encoding: "utf8",
		maxBuffer: 1 << 24,
		windowsHide: true,
		input: blobs.map((blob) => blob.toString("base64")).join("\n"),
		env: dpapiChildEnv()
	}), blobs.length);
}
function parseDpapiBatchStdout(result, expected) {
	if (result.error !== void 0) throw new Error(`Windows DPAPI batch helper failed to start: ${result.error.message}`);
	const stdout = result.stdout ?? "";
	const results = [];
	for (const raw of stdout.split(/\r?\n/)) {
		const line = raw.trim();
		if (line === DPAPI_ITEM_FAIL) {
			results.push(void 0);
			continue;
		}
		if (!line.startsWith(DPAPI_ITEM_OK_PREFIX)) continue;
		const payload = line.slice(18);
		if (!BASE64_OUTPUT.test(payload) || payload.length % 4 !== 0) {
			results.push(void 0);
			continue;
		}
		const decoded = Buffer.from(payload, "base64");
		results.push(decoded.length > 0 ? decoded : void 0);
	}
	if (results.length !== expected) {
		const stderr = result.stderr ?? "";
		throw new Error(`DPAPI batch helper answered ${results.length}/${expected} items (status=${result.status}, stderr=${JSON.stringify(stderr.slice(-300))})`);
	}
	return results;
}
/**
* One child for many blobs, falling back to one child per blob.
*
* `undefined` means "this blob did not open" — the same outcome the callers
* already produce when `unsealSession` throws, so a rejected or foreign blob
* keeps being indistinguishable from an absent session at the registry layer.
*/
function dpapiCallBatch(mode, blobs) {
	if (blobs.length === 0) return [];
	if (blobs.length === 1) {
		const [only] = blobs;
		try {
			return only === void 0 ? [void 0] : [dpapiCall(mode, only)];
		} catch {
			return [void 0];
		}
	}
	try {
		return dpapiBatchProtectedData(mode, blobs);
	} catch (error) {
		if (process.env.DSH_DOUBAO_DEBUG_PLAN === "1") process.stderr.write(`[dpapi] batch ${mode} failed, falling back per blob: ${error.message}\n`);
		return blobs.map((blob) => {
			try {
				return dpapiCall(mode, blob);
			} catch {
				return;
			}
		});
	}
}
/**
* Sealing backend for non-Windows platforms.
*
* Windows uses DPAPI (current-user scope, implemented above). Node has no
* DPAPI binding on macOS / Linux, so those platforms use AES-256-GCM with a
* 32-byte key kept in a 0600 file under ~/.dsh. That is the same trust
* boundary: another local account (or another machine) cannot open the
* session, and the key never leaves this user's home directory.
*
* The sealed blob carries a short version magic so a stale DPAPI blob — or a
* future format change — is rejected as an unknown-format blob instead of
* being misread. loadBrowserCredentials() already turns any decrypt failure
* into not-signed-in, which is exactly the right recovery (a fresh QR scan).
*/
const SEAL_KEY_FILENAME = "doubao-credentials.key";
const SEAL_MAGIC = Buffer.from("DSHD1:", "latin1");
const SEAL_IV_BYTES = 12;
const SEAL_TAG_BYTES = 16;
function sealKeyPath() {
	return join(homeDir(), ".dsh", SEAL_KEY_FILENAME);
}
/** Read the local key, creating it (0600) on first use. */
function sealKey() {
	try {
		const existing = readFileSync(sealKeyPath());
		if (existing.length === 32) return existing;
	} catch {}
	const key = randomBytes(32);
	mkdirSync(dirname(sealKeyPath()), { recursive: true });
	writeFileSync(sealKeyPath(), key, { mode: 384 });
	return key;
}
/** Seal a plaintext blob for this machine (DPAPI on win32, AES-GCM elsewhere). */
function sealBlob(plaintext) {
	if (process.platform === "win32") return dpapiCall("protect", plaintext);
	return aesSeal(sealKey(), plaintext);
}
/** Reverse sealBlob; throws on an unknown format or a failed auth tag. */
function unsealBlob(sealed) {
	if (process.platform === "win32") return dpapiCall("unprotect", sealed);
	return aesUnseal(sealKey(), sealed);
}
/** AES-256-GCM seal with an already-loaded key (see {@link sealKey}). */
function aesSeal(key, plaintext) {
	const iv = randomBytes(SEAL_IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return Buffer.concat([
		SEAL_MAGIC,
		iv,
		cipher.getAuthTag(),
		body
	]);
}
/** Reverse {@link aesSeal}; throws on an unknown format or a failed auth tag. */
function aesUnseal(key, sealed) {
	const header = SEAL_MAGIC.length + SEAL_IV_BYTES + SEAL_TAG_BYTES;
	if (sealed.length < header || !sealed.subarray(0, SEAL_MAGIC.length).equals(SEAL_MAGIC)) throw new Error("unknown sealed-session format");
	let off = SEAL_MAGIC.length;
	const iv = sealed.subarray(off, off + SEAL_IV_BYTES);
	off += SEAL_IV_BYTES;
	const tag = sealed.subarray(off, off + SEAL_TAG_BYTES);
	off += SEAL_TAG_BYTES;
	const decipher = createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(sealed.subarray(off)), decipher.final()]);
}
/**
* Seal a secret for the account registry.
*
* The registry stores many sessions in one file, so it cannot reuse the
* single-session file helpers above. The primitive is the same one: DPAPI on
* Windows, AES-256-GCM under `~/.dsh/doubao-credentials.key` elsewhere. Kept
* as a narrow export instead of a public "encrypt anything" surface.
*/
function sealAccountSecret(plaintext) {
	return sealBlob(plaintext);
}
/** Reverse {@link sealAccountSecret}; throws on tampering or a foreign key. */
function unsealAccountSecret(sealed) {
	return unsealBlob(sealed);
}
/**
* Seal many secrets in ONE helper process instead of one process each.
*
* Same primitive and same failure behaviour as {@link sealAccountSecret} — a
* seal that cannot be performed still throws — but an account pool that imports
* five sessions pays one PowerShell start-up instead of five.
*/
function sealAccountSecrets(plaintexts) {
	if (plaintexts.length === 0) return [];
	if (process.platform === "win32") return dpapiCallBatch("protect", plaintexts).map((blob, index) => {
		if (blob === void 0) throw new Error(`Windows DPAPI could not seal account secret #${index + 1}`);
		return blob;
	});
	const key = sealKey();
	return plaintexts.map((plaintext) => aesSeal(key, plaintext));
}
/**
* Unseal many secrets in ONE helper process.
*
* `undefined` marks a blob that did not open — rejected, tampered with, or
* sealed by another user or machine. It is deliberately not an exception: the
* registry keeps every other account's answer, and an account whose session
* cannot be read is already reported as "needs a fresh sign-in", which is the
* same thing the caller would do with a caught throw.
*/
function unsealAccountSecrets(sealed) {
	if (sealed.length === 0) return [];
	if (process.platform === "win32") return dpapiCallBatch("unprotect", sealed);
	const key = sealKey();
	return sealed.map((blob) => {
		try {
			return aesUnseal(key, blob);
		} catch {
			return;
		}
	});
}
/**
* Where the one usable session lives.
*
* The file name keeps the `-browser` suffix it was introduced with so an
* existing sealed session survives the upgrade that removed the client path.
*
* There is no TTL here, on purpose: the session lives ~30 days server-side and
* the FIRST rejected request is the accurate expiry signal. A clock on top of
* that could only invent failures for a session that still works.
*/
const BROWSER_CACHE_FILENAME = "doubao-credentials-browser.dpapi";
function browserCachePath() {
	return join(homeDir(), ".dsh", BROWSER_CACHE_FILENAME);
}
/** Seal browser-harvested cookies to disk. Throws if sealing fails. */
/**
* Persist a browser session, optionally without touching the quarantine.
*
* `keepQuarantine` exists for COOKIE ROTATION. A rotated `x-ms-token` is not a
* new sign-in, so it must not delete the parked session that 「恢复上次登录」
* depends on — clearing it there would quietly turn a background refresh into
* the loss of the user's only recoverable copy.
*/
function saveBrowserCredentials(pairs, options = {}) {
	const header = [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
	const payload = JSON.stringify({
		savedAt: Date.now(),
		source: "browser",
		header,
		pairs: [...pairs.entries()]
	});
	const sealed = sealBlob(Buffer.from(payload, "utf8"));
	mkdirSync(dirname(browserCachePath()), { recursive: true });
	writeFileSync(browserCachePath(), sealed, { mode: 384 });
	if (options.keepQuarantine !== true) clearQuarantinedBrowserCredentials();
}
/** Read the sealed browser session along with a failure diagnosis when unusable. */
function readBrowserCredentials() {
	let sealed;
	try {
		sealed = readFileSync(browserCachePath());
	} catch (error) {
		if (error?.code === "ENOENT") return {
			ok: false,
			kind: "missing",
			reason: "还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。"
		};
		return {
			ok: false,
			kind: "dpapi",
			reason: `本机保存的会话无法读取（${error?.message ?? String(error)}），请重新登录一次。`
		};
	}
	let parsed;
	try {
		const json = unsealBlob(sealed).toString("utf8");
		parsed = JSON.parse(json);
	} catch (error) {
		return {
			ok: false,
			kind: "dpapi",
			reason: `本机保存的会话无法解密（${error?.message ?? String(error)}），请重新登录一次。`
		};
	}
	if (typeof parsed.header !== "string" || !Array.isArray(parsed.pairs)) return {
		ok: false,
		kind: "dpapi",
		reason: "本机保存的会话格式损坏（无法解密），请重新登录一次。"
	};
	const pairs = /* @__PURE__ */ new Map();
	for (const entry of parsed.pairs) {
		if (!Array.isArray(entry) || entry.length !== 2) continue;
		const [name, value] = entry;
		if (typeof name === "string" && typeof value === "string" && name !== "") pairs.set(name, value);
	}
	const missingCore = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name));
	if (missingCore.length > 0) return {
		ok: false,
		kind: "incomplete",
		reason: `登录态不完整（缺少 ${missingCore.join(", ")}），请在豆包卡片里点「重新登录」重新扫码。`
	};
	return {
		ok: true,
		credentials: {
			ok: true,
			header: parsed.header,
			pairs
		}
	};
}
/** Read the sealed browser session, or `undefined` when absent/unusable. */
function loadBrowserCredentials() {
	const result = readBrowserCredentials();
	return result.ok ? result.credentials : void 0;
}
/** True when a sealed browser session exists on disk. */
function hasBrowserCredentials() {
	return loadBrowserCredentials() !== void 0;
}
/**
* Where a revoked sealed session is parked instead of being destroyed.
*
* One file, not a history: a second revocation before a successful sign-in
* overwrites the first, and the surviving copy is still the most recent login.
*/
function browserCacheQuarantinePath() {
	return `${browserCachePath()}.dead`;
}
/**
* Drop the sealed session (a re-login always overwrites it).
*
* QUARANTINE, not deletion. The caller reaches this by reading the server's
* 401/403 as "this login is dead", which is the right reading only MOST of the
* time: an intermediate proxy, a risk-control false positive, a second account
* overwriting the jar, or any 401 that says nothing about the cookie jar all
* leave a session that still works. Destroying the only local copy of it made
* every one of those a full QR re-scan, and the user's fix (「重新登录」) the only
* way back.
*
* So the file is renamed aside. Every normal read still sees "not signed in"
* -- the behaviour the delete was protecting -- while recovery stays a rename
* away. `saveBrowserCredentials` deletes it once a fresh sign-in has actually
* succeeded, so the quarantined copy never outlives a real login as a stale
* second account.
*/
function clearBrowserCredentials() {
	const live = browserCachePath();
	const parked = browserCacheQuarantinePath();
	if (!existsSync(live)) return;
	try {
		renameSync(live, parked);
		return;
	} catch {}
	try {
		const bytes = readFileSync(live);
		writeFileSync(parked, bytes, { mode: 384 });
		unlinkSync(live);
	} catch {
		try {
			unlinkSync(live);
		} catch {}
	}
}
/**
* Put a quarantined session back, for recovery when the 401 was not the account's.
*
* `loadDoubaoCredentials` never calls this: serving an unverified parked session
* automatically would recreate the staleness problem that deleting it was
* meant to fix (see the module header). It exists for the explicit user action
* -- 「恢复上次登录」 -- where the human is the verification.
*
* Returns false when nothing is parked, so the caller can say so honestly.
*/
function restoreBrowserCredentials() {
	const parked = browserCacheQuarantinePath();
	if (!existsSync(parked)) return false;
	try {
		renameSync(parked, browserCachePath());
		return true;
	} catch {
		return false;
	}
}
/** True when a revoked session is still parked and could be restored. */
function hasQuarantinedBrowserCredentials() {
	return existsSync(browserCacheQuarantinePath());
}
/**
* Delete a parked revoked session.
*
* Called once a fresh sign-in succeeds, so the parked file cannot outlive it as
* a restorable SECOND account: 「恢复上次登录」 would otherwise put the user back
* on the account they just signed out of.
*/
function clearQuarantinedBrowserCredentials() {
	try {
		unlinkSync(browserCacheQuarantinePath());
	} catch {}
}
const DPAPI_FAILURE_CACHE_TTL_MS = 15e3;
let cached;
/**
* Optional multi-account resolver, installed by `doubao-accounts.ts`.
*
* The single-session helpers below stay the fallback so CLI entry points
* (`doctor`, `probe`) and a fresh install — where no registry exists yet —
* keep working unchanged. Once a registry exists its active account wins,
* which makes every existing caller (`chat`, quota, check-in, status) follow
* the account the user selected without teaching each one about accounts.
*/
let activeCredentialProvider;
function setActiveCredentialProvider(provider) {
	activeCredentialProvider = provider;
	cached = void 0;
}
/**
* The session this plugin runs on: the sealed browser sign-in, or a failure that
* tells the user what to do about it.
*
* Cached in process memory for `CREDENTIAL_TTL_MS` because the read costs a
* PowerShell child process. A failure is reported as `{ ok: false, reason }`
* rather than thrown so the provider can surface an actionable message instead
* of a stack trace; the login route drops this cache, so a fresh scan is visible
* immediately. Missing-file (`ENOENT`) reads are cheap and never cached, so a
* CLI sign-in is picked up immediately without a restart.
*/
function loadDoubaoCredentials(options = {}) {
	const provided = activeCredentialProvider?.read(options.force === true);
	if (provided !== void 0) return provided;
	const now = Date.now();
	if (!options.force && cached !== void 0 && now - cached.at < cached.ttlMs) return cached.credentials;
	const read = readBrowserCredentials();
	const credentials = read.ok ? read.credentials : {
		ok: false,
		reason: read.reason,
		header: "",
		pairs: /* @__PURE__ */ new Map()
	};
	if (read.ok) cached = {
		at: now,
		credentials,
		ttlMs: CREDENTIAL_TTL_MS$1
	};
	else if (read.kind === "dpapi") cached = {
		at: now,
		credentials,
		ttlMs: DPAPI_FAILURE_CACHE_TTL_MS
	};
	else cached = void 0;
	return credentials;
}
/** Drop the in-memory cache. Used by tests and by explicit user refresh. */
function invalidateCredentialCache() {
	cached = void 0;
	activeCredentialProvider?.invalidate();
}
/**
* Revoke the sealed session on disk as well.
*
* Called when the server refuses the session. Replacing it needs a fresh QR
* scan, so keeping the file would only make every later request fail the same
* way while the card still showed a signed-in account — the user's fix
* (「重新登录」) would then look like it had no effect. Deleting it makes the
* next request say "log in", which is the truth.
*/
function clearCredentialCache() {
	cached = void 0;
	activeCredentialProvider?.invalidate();
	clearBrowserCredentials();
}
//#endregion
//#region src/doubao-route.ts
/**
* Imported, never re-typed.
*
* The first draft of this module hard-coded the model id, which disagreed with
* the catalog and would have silently allowed a 生图 turn onto the page path.
* The catalog is the single source of truth for model identity.
*/
/**
* Whether a turn may ever reach the official page.
*
* Task turns, skill turns and the image model keep their specialized channels.
* Everything else can go through a real browser, which signs with the TLS/JS
* fingerprint Node cannot imitate — measured 2026-11-26, the direct path was
* refused while the same account answered normally through the page.
*/
function pageEligible(facts) {
	if (facts.taskMode || facts.hasImages) return false;
	if (facts.skill !== void 0) return false;
	if (facts.modelKey === "image-gen") return false;
	if (!facts.pageAvailable) return false;
	return facts.forcedPage || facts.pageEnabled;
}
/**
* The egress the FIRST attempt uses.
*
* Kept separate from {@link planAttempts} because it is also the answer the shim
* reports when describing where a turn went.
*/
function primaryEgress(facts) {
	return pageEligible(facts) ? "page" : "direct";
}
/**
* Plan the REMAINING attempts after a failure, in order.
*
* Returns an empty list when nothing else may be tried — which is the common
* case: most failures are terminal, and a rescue is only safe while nothing was
* shown to the user.
*
* The two rules that matter, both learned the hard way:
*
*   - A rescue must not replay a turn that already streamed text. Duplicated
*     answers are worse than a clean failure.
*   - A task turn whose runtime is missing falls back to PLAIN mode on the same
*     channel before the page is considered. The runtime is attached by the
*     desktop client, so dropping task mode is what actually unsticks it.
*/
function planAttempts(facts, failure) {
	const attempts = [];
	if (facts.taskMode && !facts.taskOnly && !facts.hasImages && failure.taskRuntimeMissing && !failure.emittedText) attempts.push({
		egress: "direct",
		dropsTaskMode: true,
		reason: "task-fallback"
	});
	if (failure.riskChallenge && !failure.emittedText) {
		if (pageEligible({
			...facts,
			forcedPage: true
		})) attempts.push({
			egress: "page",
			dropsTaskMode: facts.taskMode,
			reason: "risk-rescue"
		});
	}
	return attempts;
}
//#endregion
//#region src/doubao-stream.ts
/** Incrementally parse lines and retain only the unfinished line and frame. */
var FrameParser = class {
	frame;
	lineParts = [];
	push(chunk) {
		const frames = [];
		let start = 0;
		let consumed = 0;
		for (let newline = chunk.indexOf("\n"); newline !== -1; newline = chunk.indexOf("\n", start)) {
			let line = chunk.slice(start, newline);
			start = newline + 1;
			if (this.lineParts.length > 0) {
				this.lineParts.push(line);
				line = this.lineParts.join("");
				this.lineParts = [];
			}
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (line === "") {
				consumed = start;
				const frame = this.frame;
				this.frame = void 0;
				if (frame !== void 0 && (frame.data.length > 0 || frame.event !== void 0)) frames.push({
					...frame.id !== void 0 ? { id: frame.id } : {},
					...frame.event !== void 0 ? { event: frame.event } : {},
					data: frame.data.join("\n")
				});
				continue;
			}
			if (line.startsWith(":")) continue;
			const colon = line.indexOf(":");
			const field = colon < 0 ? line : line.slice(0, colon);
			if (field !== "id" && field !== "event" && field !== "data") continue;
			const valueStart = colon + (line[colon + 1] === " " ? 2 : 1);
			const value = colon < 0 ? "" : line.slice(valueStart);
			this.frame ??= { data: [] };
			if (field === "event") this.frame.event = value;
			else if (field === "id") this.frame.id = value;
			else this.frame.data.push(value);
		}
		if (start < chunk.length) this.lineParts.push(chunk.slice(start));
		return {
			frames,
			consumed
		};
	}
};
/** Parse complete frames from one buffer and return their untouched tail. */
function parseFrames(buffer) {
	const { frames, consumed } = new FrameParser().push(buffer);
	return {
		frames,
		rest: buffer.slice(consumed)
	};
}
/**
* Raised when the upstream goes silent for longer than its budget.
*
* Carries the same Chinese wording the shim has always shown, because the shim
* classifies a provider failure by matching that phrasing.
*/
var StreamSilenceError = class extends Error {
	retryable;
	constructor(budgetMs) {
		super(`豆包 ${String(Math.round(budgetMs / 1e3))} 秒没有回传任何数据，已中止这一轮（网络中断或上游卡住）。`);
		this.name = "StreamSilenceError";
		this.retryable = true;
	}
};
/**
* Yield decoded frames from a response body, enforcing two silence budgets.
*
* The two budgets are deliberately separate. Measured 2026-11-29 on a healthy
* session: one short turn in six sat 83 s before its first byte, and a long
* DeepSeek turn took 28 s to first token. A single overall deadline would kill
* both; one shared idle window would let a stalled socket sit far longer than a
* turn that is merely thinking. `fetch` has no receive timeout of its own, so
* without this a stalled socket never errors and the turn never ends.
*/
async function* readFrames(reader, options = {}) {
	const firstEventMs = options.firstEventMs ?? 12e4;
	const idleMs = options.idleMs ?? 24e4;
	const decoder = new TextDecoder();
	const parser = new FrameParser();
	let sawFrame = false;
	const readChunk = async () => {
		const budget = sawFrame ? idleMs : firstEventMs;
		if (budget <= 0) return await reader.read();
		let timer;
		const deadline = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new StreamSilenceError(budget)), budget);
		});
		try {
			return await Promise.race([reader.read(), deadline]);
		} finally {
			if (timer !== void 0) clearTimeout(timer);
		}
	};
	try {
		while (true) {
			const { done, value } = await readChunk();
			if (done) {
				yield* parser.push(`${decoder.decode()}\n\n`).frames;
				return;
			}
			const { frames } = parser.push(decoder.decode(value, { stream: true }));
			if (frames.length > 0) sawFrame = true;
			for (const frame of frames) yield frame;
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
/**
* Decide the verdict for a stream that has ended.
*
* A stream that ended without the server's own end marker was cut off. Reporting
* that as a normal stop hands the caller a truncated answer that looks complete
* — the worst outcome, because nothing downstream can detect it. This is the
* reference implementation's rule (`settleStream` in `wire.js`).
*/
function settleStream(state) {
	const empty = !state.sawContent && !state.sawToolCall;
	return {
		truncated: !state.terminated,
		empty
	};
}
//#endregion
//#region src/doubao-thinking-guard.ts
/**
* Pathological-repetition guard for Doubao's 深度思考 stream.
*
* WHY. A reasoning model can enter a loop that never terminates: the same
* sentence, the same "Let me write. / OK. / Final." cadence, repeated for the
* whole output budget. On Doubao that is not merely ugly — the turn keeps the
* quota window open and never produces an answer, and the user has no signal
* beyond "thinking" that never ends.
*
* WHAT IS BORROWED. The detection rule is taken from the TRAE channel in
* dsh-our-free-model (MIT, `vendor/channel-pack/src/sse.ts`): a tail window of
* ~3000 characters, the ratio of DISTINCT characters to total characters in
* that window, plus a floor on how much text has sustained the loop. The window
* ratio is measured by characters, not by lines, because a list of very short
* lines ("1.", "2.", "- a") is normal output whose line-count ratio looks
* pathological, while a real loop repeats sentences and therefore repeats
* characters. The sustained-volume floor is what keeps an early wobble that
* recovers from being cut: TRAE's own measurements had a self-healing sample
* whose ratio dipped for ~1 KB and then produced a tool call.
*
* WHAT IS DIFFERENT. This guard never cancels the upstream turn. Doubao can
* still answer after the reasoning ends, and cutting the socket would discard
* an answer that is already on its way; the caller only stops RELAYING the
* reasoning deltas, which is the part the user cannot act on.
*
* @module dsh-connect-doubao-diy/thinking-guard
*/
/** Tail window the ratio is computed over. */
const DEFAULT_WINDOW_CHARS = 3e3;
/** Below this ratio the window is repetitive enough to count as looping. */
const DEFAULT_MAX_DISTINCT_CHAR_RATIO = .35;
/** A loop needs at least this many non-empty lines in the window. */
const DEFAULT_MIN_LINES = 40;
/**
* Sustained repetitive volume before the verdict is delivered.
*
* A self-healing wobble must not be cut, and a short burst of repeated filler
* ("Hmm.") is not a loop; 2000 characters is roughly a paragraph of genuine
* repetition and far above the ~1 KB wobble observed in the reference data.
*/
const DEFAULT_MIN_LOOP_CHARS = 2e3;
/** Whether the guard runs; any explicit falsy value disables it. */
function thinkingGuardEnabled(raw = process.env.DSH_DOUBAO_THINKING_GUARD) {
	if (raw === void 0) return true;
	const value = raw.trim().toLowerCase();
	return !(value === "0" || value === "false" || value === "no" || value === "off");
}
function createThinkingLoopGuard(options = {}) {
	const windowChars = options.windowChars ?? DEFAULT_WINDOW_CHARS;
	const maxRatio = options.maxDistinctCharRatio ?? DEFAULT_MAX_DISTINCT_CHAR_RATIO;
	const minLines = options.minLines ?? DEFAULT_MIN_LINES;
	const minLoopChars = options.minLoopChars ?? DEFAULT_MIN_LOOP_CHARS;
	let text = "";
	let detected = false;
	let runChars = 0;
	let hit;
	return {
		get detected() {
			return detected;
		},
		get diagnostics() {
			return hit;
		},
		observe(delta) {
			if (detected || delta === "") return false;
			text += delta;
			const lines = text.slice(Math.max(0, text.length - windowChars)).split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
			const totalChars = lines.reduce((sum, line) => sum + line.length, 0);
			const distinctChars = [...new Set(lines)].reduce((sum, line) => sum + line.length, 0);
			const ratio = totalChars === 0 ? 1 : distinctChars / totalChars;
			if (!(lines.length >= minLines && ratio < maxRatio)) {
				runChars = 0;
				return false;
			}
			runChars += delta.length;
			if (runChars < minLoopChars) return false;
			detected = true;
			hit = {
				observedChars: text.length,
				lines: lines.length,
				distinctLines: new Set(lines).size,
				distinctCharRatio: ratio,
				runChars
			};
			return true;
		}
	};
}
//#endregion
//#region src/doubao-auth-browser.ts
/**
* Browser-based sign-in for the Doubao plugin.
*
* WHY THIS EXISTS
*
* This is the ONLY way the plugin obtains a session. It used to be the fallback
* for machines without the desktop app, while the primary path decrypted the
* app's own cookie jar; that primary path is gone (see `./doubao-auth.ts` for
* why) because the running app locks its cookie database exclusively — which is
* exactly the state this plugin is meant to run in.
*
* Doubao's passport endpoints are plain HTTPS + a `sessionid` cookie, and
* `a_bogus`/`msToken` are NOT verified for the account/quota calls this plugin
* makes — measured 2026-11-07: a request with a deliberately corrupted `a_bogus`
* still answered 200, and only the cookie mattered. So a single interactive
* sign-in in a real Chromium is enough, with no app and no signature algorithm.
*
* HOW
*
* Spawn Chrome/Edge against a DEDICATED profile under `~/.dsh` and drive it over
* the DevTools protocol. `Storage.getCookies` is browser-scoped, so one call
* returns every cookie for every context — no target attach, no page reload.
* The profile persists between logins, so the second run usually finds the
* session still valid and needs no scan at all.
*
* SECURITY: the returned pairs are the user's live session. They are handed to
* `doubao-auth.ts`, which seals them (Windows DPAPI / AES-256-GCM elsewhere)
* before anything touches disk. Nothing here logs a value.
*
* @module dsh-connect-doubao-diy/auth-browser
*/
/** Domains whose cookies belong to Doubao (the passport jar spans several). */
const DOUBAO_DOMAIN = /(^|\.)(doubao|bytedance|zijieapi)\.com$/i;
/** Where the dedicated Chromium profile lives. Persisted on purpose. */
function browserProfileDir() {
	return join(homeDir(), ".dsh", "doubao-browser-profile");
}
const DEFAULT_DEBUG_PORT = 9333;
/** Host page for the sign-in. `/chat` is the page that actually mints the jar. */
const LOGIN_URL = "https://www.doubao.com/chat/";
/**
* Chromium locations on macOS and Linux.
*
* `spawn(exe, args)` runs the binary directly (no shell), so paths with spaces
* are fine. `homedir()` is called at lookup time rather than module load so it
* reflects the current environment and can be redirected in tests.
*/
function posixCandidates() {
	const home = homeDir();
	const bundles = [
		["Google Chrome.app", "Google Chrome"],
		["Microsoft Edge.app", "Microsoft Edge"],
		["Chromium.app", "Chromium"],
		["Google Chrome Canary.app", "Google Chrome Canary"],
		["Arc.app", "Arc"]
	];
	const candidates = [];
	for (const [app, binary] of bundles) {
		const inside = join("Contents", "MacOS", binary);
		candidates.push(join("/Applications", app, inside));
		candidates.push(join(home, "Applications", app, inside));
	}
	candidates.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome-beta", "/usr/bin/google-chrome-unstable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable", "/usr/bin/microsoft-edge-beta", "/usr/bin/microsoft-edge-dev", "/usr/bin/msedge", "/usr/bin/brave-browser", "/usr/bin/brave-browser-stable", "/usr/bin/opera", "/usr/bin/vivaldi", "/var/lib/flatpak/app/com.google.Chrome/current/active/export/bin/com.google.Chrome", "/var/lib/flatpak/app/com.microsoft.Edge/current/active/export/bin/com.microsoft.Edge", "/var/lib/flatpak/app/org.chromium.Chromium/current/active/export/bin/org.chromium.Chromium", "/snap/bin/chromium", "/snap/bin/google-chrome");
	for (const name of [
		"google-chrome",
		"chromium",
		"chromium-browser",
		"microsoft-edge",
		"brave-browser"
	]) {
		const found = whichBinary(name);
		if (found !== void 0) candidates.push(found);
	}
	return candidates;
}
/**
* Resolve one executable name through PATH.
*
* Returns undefined instead of throwing: a missing `which` (or a host that
* sandboxes child processes) must degrade to "not found here", because the
* caller's next step is simply the next candidate.
*/
function whichBinary(name) {
	try {
		const res = spawnSync("which", [name], { encoding: "utf8" });
		if (res.status !== 0 || typeof res.stdout !== "string") return void 0;
		const first = res.stdout.split(/\r?\n/).find((line) => line.trim() !== "");
		return first === void 0 ? void 0 : first.trim();
	} catch {
		return;
	}
}
/** Candidate Chrome/Edge binary locations on win32, system and per-user installs. */
function browserCandidates(env = process.env) {
	const roots = [
		env.LOCALAPPDATA,
		env.ProgramFiles,
		env["ProgramFiles(x86)"],
		env.ProgramW6432,
		"C:\\Program Files",
		"C:\\Program Files (x86)"
	].filter((value) => typeof value === "string" && value.trim() !== "");
	const suffixes = [[
		"Google",
		"Chrome",
		"Application",
		"chrome.exe"
	], [
		"Microsoft",
		"Edge",
		"Application",
		"msedge.exe"
	]];
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const root of roots) for (const parts of suffixes) {
		const candidate = win32.join(root, ...parts);
		const key = candidate.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(candidate);
	}
	return out;
}
/** Last resort on win32: the shell's own App Paths registration. */
function registryBrowserLookup() {
	if (process.platform !== "win32") return void 0;
	for (const key of [
		"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
		"HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
		"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe",
		"HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe"
	]) try {
		const res = spawnSync("reg", [
			"query",
			key,
			"/ve"
		], {
			encoding: "utf8",
			timeout: 1500,
			windowsHide: true
		});
		if (res.status !== 0 || typeof res.stdout !== "string") continue;
		for (const line of res.stdout.split(/\r?\n/)) {
			const match = /REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i.exec(line.trim());
			if (!match) continue;
			const candidate = match[1].trim().replace(/^"|"$/g, "");
			if (candidate !== "" && existsSync(candidate)) return candidate;
		}
	} catch {}
}
/**
* Find an installed Chromium binary, or `undefined`.
*
* `DSH_DOUBAO_CHROME` lets a user point at any binary explicitly (a portable
* install, a non-default bundle name, etc.); it wins when the file exists.
* Otherwise the platform picks a list: win32 covers per-user and system installs
* and falls back to the shell's App Paths registration, while macOS / Linux use
* .app bundles and well-known executables.
*/
function findBrowser() {
	const override = process.env.DSH_DOUBAO_CHROME;
	if (override !== void 0 && override !== "" && existsSync(override)) return override;
	const candidates = process.platform === "win32" ? browserCandidates() : posixCandidates();
	for (const candidate of candidates) if (existsSync(candidate)) return candidate;
	return registryBrowserLookup();
}
function sleep$1(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}
async function allocateDebugPort() {
	return await new Promise((resolve) => {
		const server = createServer();
		server.unref();
		server.on("error", () => resolve(DEFAULT_DEBUG_PORT));
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address !== null ? address.port : DEFAULT_DEBUG_PORT;
			server.close(() => resolve(port > 0 ? port : DEFAULT_DEBUG_PORT));
		});
	});
}
async function probeDevtools(port) {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2e3) });
		if (response.ok) {
			const body = await response.json();
			if (typeof body.webSocketDebuggerUrl === "string") return body.webSocketDebuggerUrl;
		}
	} catch {}
}
/**
* Poll `http://127.0.0.1:<port>/json/version` until it answers or the budget
* runs out.
*
* A launcher process exiting is NOT a reason to stop polling. On Windows the
* `msedge.exe` launcher hands the URL off and exits in ~50ms while the real
* browser — with our dedicated profile and dynamic debug port — is still
* starting and serves CDP ~400ms later. Bailing out on `isChildExited()`
* aborted sign-in before the user ever saw the window (#41).
*/
async function waitForDevtools(port, deadline, isChildExited) {
	while (Date.now() < deadline) {
		const wsUrl = await probeDevtools(port);
		if (wsUrl !== void 0) return {
			wsUrl,
			port,
			attachedExisting: false
		};
		if (isChildExited()) {
			const existing = await probeDevtools(DEFAULT_DEBUG_PORT);
			if (existing !== void 0) return {
				wsUrl: existing,
				port: DEFAULT_DEBUG_PORT,
				attachedExisting: true
			};
		}
		await sleep$1(300);
	}
}
/**
* True only when the browser we attached to is really unreachable.
*
* `childExited` alone is not enough: the Windows launcher exits immediately
* while CDP on our dynamic port stays up for the whole sign-in. Callers must
* probe the endpoint before telling the user their browser closed (#41).
*/
/** The one wording for "the browser we drove is gone", used by both exits. */
const BROWSER_GONE_REASON = "浏览器窗口已关闭，登录未完成。";
async function isBrowserGone(childExited, attachedExisting, port) {
	if (!childExited || attachedExisting) return false;
	return await probeDevtools(port) === void 0;
}
function openSocket(url) {
	const Ctor = globalThis.WebSocket;
	return Ctor === void 0 ? void 0 : new Ctor(url);
}
/** Run a single browser-level CDP command and return its `result` payload. */
async function cdpCommand(wsUrl, method, params = {}, timeoutMs = 15e3) {
	const socket = openSocket(wsUrl);
	if (socket === void 0) throw new Error("this Node build has no global WebSocket");
	return await new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			try {
				socket.close();
			} catch {}
			reject(/* @__PURE__ */ new Error(`CDP timeout while running ${method}`));
		}, timeoutMs);
		socket.addEventListener("open", () => {
			socket.send(JSON.stringify({
				id: 1,
				method,
				params
			}));
		});
		socket.addEventListener("error", () => {
			clearTimeout(timer);
			reject(/* @__PURE__ */ new Error("CDP socket error"));
		});
		socket.addEventListener("message", (event) => {
			const data = event.data;
			if (typeof data !== "string") return;
			let message;
			try {
				message = JSON.parse(data);
			} catch {
				return;
			}
			if (message.id !== 1) return;
			clearTimeout(timer);
			try {
				socket.close();
			} catch {}
			if (message.error !== void 0) {
				reject(new Error(String(message.error.message ?? "CDP error")));
				return;
			}
			resolve(message.result ?? {});
		});
	});
}
/**
* One `Storage.getCookies` round-trip.
*
* Browser-scoped on purpose: the page target may still be navigating, and
* attaching to it would race the sign-in redirect chain.
*/
async function readCookies(wsUrl, timeoutMs = 15e3) {
	const cookies = (await cdpCommand(wsUrl, "Storage.getCookies", {}, timeoutMs)).cookies;
	return Array.isArray(cookies) ? cookies : [];
}
async function clearCookiesAndReload(wsUrl, port) {
	await cdpCommand(wsUrl, "Storage.clearCookies", {}).catch(() => {});
	const pageWs = await chatTarget(port);
	if (pageWs !== void 0) await cdpCommand(pageWs, "Page.navigate", { url: LOGIN_URL }, 5e3).catch(() => {});
}
async function verifySessionOnline(header) {
	try {
		const response = await fetch("https://www.doubao.com/passport/account/info/v2/?aid=497858&device_platform=web", {
			method: "GET",
			headers: {
				cookie: header,
				Referer: LOGIN_URL,
				accept: "application/json, text/plain, */*"
			},
			signal: AbortSignal.timeout(5e3)
		});
		if (response.status === 401 || response.status === 403) return "rejected";
		if (!response.ok) return "unknown";
		const payload = await response.json();
		if (typeof payload.data?.name === "string" && payload.data.name !== "") return "valid";
		return "rejected";
	} catch {
		return "unknown";
	}
}
/** Pick the Doubao cookies into `name → value`. */
function pickPairs(cookies) {
	const pairs = /* @__PURE__ */ new Map();
	for (const cookie of cookies) {
		const name = cookie.name;
		const value = cookie.value;
		const domain = cookie.domain;
		if (typeof name !== "string" || typeof value !== "string" || value === "") continue;
		if (typeof domain !== "string" || !DOUBAO_DOMAIN.test(domain.replace(/^\./, ""))) continue;
		if (!pairs.has(name)) pairs.set(name, value);
	}
	return pairs;
}
function buildCookieHeader(pairs) {
	return [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}
/**
* Kill a spawned browser including its renderer children.
*
* Windows needs `taskkill /T` because `child.kill()` leaves renderer/gpu
* children holding the user-data-dir. On POSIX taskkill does not exist:
* spawnSync returns a status of null with error ENOENT and does NOT throw,
* so the old `catch { child.kill() }` fallback never ran — the sign-in Chrome
* (and its debug port) leaked after every login and the next re-login failed
* with a port-occupied error. Kill the spawned process directly here;
* Chromium reaps its own renderers on SIGTERM.
*/
function terminate(child) {
	if (child.pid === void 0) return;
	if (process.platform === "win32") {
		try {
			spawnSync("taskkill", [
				"/PID",
				String(child.pid),
				"/T",
				"/F"
			], { stdio: "ignore" });
		} catch {
			try {
				child.kill();
			} catch {}
		}
		return;
	}
	try {
		child.kill("SIGTERM");
	} catch {}
}
/**
* Stop a spawned browser and wait for it to actually exit.
*
* The disposable check-in browser needs its profile directory deleted right
* after this returns, so a fire-and-forget signal is not enough: on POSIX a
* polite SIGTERM is followed by SIGKILL after a second when the process is
* still alive. `terminate` above stays synchronous for the sign-in loop, which
* only needs to nudge the window closed.
*/
async function terminateBrowser(child) {
	if (child.pid === void 0 || child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform === "win32") {
		await new Promise((resolve) => {
			spawnSync("taskkill", [
				"/PID",
				String(child.pid),
				"/T",
				"/F"
			], {
				stdio: "ignore",
				timeout: 5e3
			});
			resolve();
		});
		return;
	}
	const exited = new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			resolve();
			return;
		}
		child.once("exit", () => {
			resolve();
		});
	});
	try {
		child.kill("SIGTERM");
	} catch {}
	await Promise.race([exited, sleep$1(1e3)]);
	if (child.exitCode === null && child.signalCode === null) {
		try {
			child.kill("SIGKILL");
		} catch {}
		await Promise.race([exited, sleep$1(1e3)]);
	}
}
/**
* Run one interactive sign-in and return the harvested cookies.
*
* The caller decides where the credentials go; this function never writes them
* anywhere. A browser window stays open for the whole budget, so the user can
* finish a QR scan or an SMS code at their own pace.
*/
async function browserLogin(options = {}) {
	const say = options.onProgress ?? (() => {});
	const exe = findBrowser();
	if (exe === void 0) return {
		ok: false,
		reason: "没找到 Chrome 或 Edge。浏览器扫码登录需要一个 Chromium 内核的浏览器。"
	};
	const timeoutMs = options.timeoutMs ?? 3e5;
	const deadline = Date.now() + timeoutMs;
	const profile = browserProfileDir();
	mkdirSync(profile, { recursive: true });
	const port = await allocateDebugPort();
	let childExited = false;
	let spawnError;
	const child = spawn(exe, [
		`--remote-debugging-port=${String(port)}`,
		`--user-data-dir=${profile}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-features=Translate",
		LOGIN_URL
	], {
		stdio: "ignore",
		detached: false
	});
	child.once("exit", () => {
		childExited = true;
	});
	child.once("error", (error) => {
		spawnError = error;
		childExited = true;
	});
	let attachedExisting = false;
	try {
		say("已打开浏览器，请在弹出的窗口里扫码或短信登录…");
		const attached = await waitForDevtools(port, Math.min(deadline, Date.now() + 2e4), () => childExited);
		if (attached === void 0) {
			if (spawnError !== void 0) return {
				ok: false,
				reason: `无法启动登录浏览器：${spawnError.message}`
			};
			if (childExited) return {
				ok: false,
				reason: "登录浏览器启动后立即退出（可能已有同配置窗口占用，请关闭后再试）。"
			};
			return {
				ok: false,
				reason: `浏览器调试端口 ${String(port)} 没起来（可能被安全软件拦截或端口被占用）。`
			};
		}
		const wsUrl = attached.wsUrl;
		const activePort = attached.port;
		attachedExisting = attached.attachedExisting;
		let lastNote = 0;
		let checkedInitial = false;
		let preferredWaitStartedAt;
		while (Date.now() < deadline) {
			if (await isBrowserGone(childExited, attachedExisting, activePort)) return {
				ok: false,
				reason: BROWSER_GONE_REASON
			};
			let cookies = [];
			try {
				cookies = await readCookies(wsUrl);
			} catch (error) {
				if (await isBrowserGone(childExited, attachedExisting, activePort)) return {
					ok: false,
					reason: BROWSER_GONE_REASON
				};
				say(`读取登录态失败，重试中：${error.message}`);
				await sleep$1(1500);
				continue;
			}
			let pairs = pickPairs(cookies);
			if (!checkedInitial) {
				checkedInitial = true;
				if (pairs.get("sessionid") !== void 0) {
					if ((CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name)).length > 0 ? "rejected" : await verifySessionOnline(buildCookieHeader(pairs))) === "rejected") {
						say("检测到旧登录态已失效，已清理，请在窗口里重新扫码登录…");
						await clearCookiesAndReload(wsUrl, activePort);
						await sleep$1(1200);
						continue;
					}
				}
			}
			if (pairs.get("sessionid") !== void 0) {
				const missingCore = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name));
				if (missingCore.length > 0) {
					say(`登录已开始，等待核心 cookie 补齐（缺 ${missingCore.join(", ")}）…`);
					await sleep$1(1e3);
					continue;
				}
				const missingPreferred = REQUIRED_COOKIE_NAMES.filter((name) => !pairs.get(name));
				if (missingPreferred.length > 0) {
					preferredWaitStartedAt ??= Date.now();
					if (Date.now() - preferredWaitStartedAt < Math.min(6e3, Math.max(0, deadline - Date.now() - 2e3))) {
						say(`登录已开始，等待辅助 cookie 补齐（缺 ${missingPreferred.join(", ")}）…`);
						await sleep$1(500);
						continue;
					}
				}
				say(`已取到登录态（${String(pairs.size)} 条 cookie）`);
				const fingerprint = await captureFingerprintFromPort(activePort, Math.min(8e3, Math.max(1e3, deadline - Date.now())));
				if (fingerprint !== void 0) try {
					writeBrowserFingerprint(fingerprint);
					say("已记录网页身份（UA / Referer / aid / device_id）");
				} catch {}
				try {
					const refreshed = pickPairs(await readCookies(wsUrl, 5e3));
					if (CORE_AUTH_COOKIE_NAMES.every((name) => refreshed.get(name))) pairs = refreshed;
				} catch {}
				const header = buildCookieHeader(pairs);
				return {
					ok: true,
					pairs,
					header,
					...fingerprint === void 0 ? {} : { fingerprint: "captured" }
				};
			}
			if (Date.now() - lastNote > 1e4) {
				lastNote = Date.now();
				say(`… 等待扫码（已看到 ${String(cookies.length)} 条浏览器 cookie）`);
			}
			await sleep$1(2e3);
		}
		return {
			ok: false,
			reason: "等待登录超时。扫码完成后请重试。"
		};
	} finally {
		if (!attachedExisting && !childExited) terminate(child);
	}
}
/**
* Params that must never be frozen into a config file.
*
* `msToken` / `a_bogus` are per-request signatures and `web_tab_id` is minted
* by the client on every call — persisting any of them would replay a stale
* value on every future request.
*/
const VOLATILE_QUERY = /* @__PURE__ */ new Set([
	"mstoken",
	"ms_token",
	"a_bogus",
	"x-bogus",
	"_signature",
	"web_tab_id"
]);
/** Drop per-request/secret params, keep the stable identity. */
function sanitizeFingerprintQuery(input) {
	const entries = typeof input === "string" ? [...new URLSearchParams(input).entries()] : input instanceof URLSearchParams ? [...input.entries()] : Object.entries(input);
	const out = {};
	for (const [rawKey, value] of entries) {
		const key = rawKey.trim();
		if (key === "" || value === "") continue;
		if (VOLATILE_QUERY.has(key.toLowerCase())) continue;
		out[key] = value;
	}
	return out;
}
/**
* Build a fingerprint from ONE observed request, or undefined when the request
* is not a Doubao app call we can trust (other host, no aid, no user agent).
*/
function fingerprintFromRequest(url, headers) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return;
	}
	if (parsed.hostname !== "www.doubao.com") return void 0;
	const query = sanitizeFingerprintQuery(parsed.searchParams);
	if (query.aid === void 0) return void 0;
	const userAgent = headers["User-Agent"] ?? headers["user-agent"] ?? "";
	if (userAgent === "") return void 0;
	const referer = headers.Referer ?? headers.referer ?? `${parsed.origin}/chat/`;
	const secChUa = headers["sec-ch-ua"] ?? headers["Sec-CH-UA"];
	return {
		userAgent,
		referer,
		...secChUa === void 0 ? {} : { secChUa },
		query
	};
}
/** Where the captured identity lives. The upstream client reads this file. */
function browserFingerprintPath() {
	return join(homeDir(), ".dsh", "doubao-browser-fingerprint.json");
}
/** Persist the fingerprint where the upstream client reads it. No credentials. */
function writeBrowserFingerprint(fingerprint) {
	const path = browserFingerprintPath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(fingerprint, null, 2) + "\n", "utf8");
	return path;
}
/** Read the captured identity back, or undefined when none is usable. */
function readBrowserFingerprint() {
	try {
		const parsed = JSON.parse(readFileSync(browserFingerprintPath(), "utf8"));
		const query = parsed.query;
		if (typeof parsed.userAgent !== "string" || typeof parsed.referer !== "string") return void 0;
		if (query === void 0 || typeof query !== "object" || Array.isArray(query)) return void 0;
		const pairs = Object.entries(query).filter((entry) => typeof entry[1] === "string");
		return {
			userAgent: parsed.userAgent,
			referer: parsed.referer,
			...typeof parsed.secChUa === "string" ? { secChUa: parsed.secChUa } : {},
			query: Object.fromEntries(pairs)
		};
	} catch {
		return;
	}
}
/**
* Best-effort capture from whatever devtools browser is listening on `port`.
*
* Never throws: a capture failure leaves the caller's session valid and only
* degrades the request identity back to the desktop one. Exported so the login
* flow and the CLI share one implementation (and one test).
*/
async function captureFingerprintFromPort(port, timeoutMs = 8e3) {
	try {
		const budget = Math.max(1e3, timeoutMs);
		const wsUrl = await waitForChatTarget(port, Date.now() + Math.min(budget, 5e3));
		if (wsUrl === void 0) return void 0;
		return await readFingerprint(wsUrl, Date.now() + budget);
	} catch {
		return;
	}
}
async function chatTarget(port) {
	try {
		const response = await fetch(`http://127.0.0.1:${String(port)}/json/list`, { signal: AbortSignal.timeout(1500) });
		if (!response.ok) return void 0;
		const page = (await response.json()).find((target) => target.type === "page" && typeof target.url === "string" && target.url.includes("doubao.com"));
		return typeof page?.webSocketDebuggerUrl === "string" ? page.webSocketDebuggerUrl : void 0;
	} catch {
		return;
	}
}
async function waitForChatTarget(port, deadline) {
	while (Date.now() < deadline) {
		const socketUrl = await chatTarget(port);
		if (socketUrl !== void 0) return socketUrl;
		await sleep$1(400);
	}
}
/**
* Watch ONE real app request on the page and read its identity.
*
* Nothing is typed and no turn is sent: the page is reloaded so it re-issues
* the requests it makes on its own, and the first call carrying `aid` is the
* sample. A reload costs no inference quota.
*/
async function readFingerprint(wsUrl, deadline) {
	const socket = openSocket(wsUrl);
	if (socket === void 0) throw new Error("this Node build has no global WebSocket");
	let id = 0;
	const call = (method, params = {}) => {
		id += 1;
		socket.send(JSON.stringify({
			id,
			method,
			params
		}));
	};
	return await new Promise((resolve, reject) => {
		let settled = false;
		const finish = (run) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				socket.close();
			} catch {}
			run();
		};
		const timer = setTimeout(() => {
			finish(() => reject(/* @__PURE__ */ new Error("等待官方页面的请求超时")));
		}, Math.max(1e3, deadline - Date.now()));
		socket.addEventListener("error", () => {
			finish(() => reject(/* @__PURE__ */ new Error("CDP socket error")));
		});
		socket.addEventListener("open", () => {
			call("Network.enable");
			setTimeout(() => {
				if (!settled) call("Page.reload", { ignoreCache: false });
			}, 600);
		});
		socket.addEventListener("message", (event) => {
			const data = event.data;
			if (typeof data !== "string") return;
			let message;
			try {
				message = JSON.parse(data);
			} catch {
				return;
			}
			if (message.method !== "Network.requestWillBeSent") return;
			const request = message.params?.request;
			if (request === void 0 || typeof request.url !== "string") return;
			const headers = request.headers;
			if (headers === void 0) return;
			const fingerprint = fingerprintFromRequest(request.url, headers);
			if (fingerprint === void 0) return;
			finish(() => resolve(fingerprint));
		});
	});
}
/**
* Capture the official page's request identity.
*
* Attaches to an already-open debugging browser first; otherwise opens the same
* dedicated profile the QR login uses and closes it afterwards. The profile
* keeps its device ids across runs, so repeated captures stay consistent.
*/
async function captureBrowserFingerprint(options = {}) {
	const say = options.onProgress ?? (() => {});
	const port = options.port ?? 9333;
	const budget = options.timeoutMs ?? 3e4;
	const deadline = Date.now() + budget;
	let spawned;
	let wsUrl = await chatTarget(port);
	if (wsUrl === void 0) {
		const exe = findBrowser();
		if (exe === void 0) return {
			ok: false,
			reason: "没找到 Chrome 或 Edge。"
		};
		const profile = browserProfileDir();
		mkdirSync(profile, { recursive: true });
		spawned = spawn(exe, [
			`--remote-debugging-port=${String(port)}`,
			`--user-data-dir=${profile}`,
			"--no-first-run",
			"--no-default-browser-check",
			LOGIN_URL
		], {
			stdio: "ignore",
			detached: false
		});
		say("已打开官方页面，正在读取它自己的请求身份…");
		wsUrl = await waitForChatTarget(port, Math.min(deadline, Date.now() + 2e4));
	} else say("已连接到正在运行的官方页面，正在读取它的请求身份…");
	if (wsUrl === void 0) {
		if (spawned !== void 0) terminate(spawned);
		return {
			ok: false,
			reason: `调试端口 ${String(port)} 上没找到豆包页面（可能被占用或浏览器没起来）。`
		};
	}
	try {
		return {
			ok: true,
			fingerprint: await readFingerprint(wsUrl, Math.min(deadline, Date.now() + 2e4))
		};
	} catch (error) {
		return {
			ok: false,
			reason: error.message
		};
	} finally {
		if (spawned !== void 0) terminate(spawned);
	}
}
//#endregion
//#region src/doubao-browser-relay.ts
/**
* Official-browser request relay.
*
* The QR login proves the account to Doubao, but it does not make a Node fetch
* look like the official web client. This module deliberately does NOT build a
* chat request or reproduce a_bogus: it asks the official page to send the turn
* itself, then reads the response stream that page produced.
*
* Current scope: ordinary chat. Task mode keeps its existing local-tool path.
* The official page chooses its own model and signs the request. IO.read drains
* the resulting CDP body stream until the terminal SSE event; the existing SSE
* parser still handles every frame afterwards.
*/
const DEFAULT_PORT = 9333;
const DEFAULT_TIMEOUT_MS = 12e4;
const CHAT_URL = "https://www.doubao.com/chat/";
function config() {
	try {
		const path = join(homeDir(), ".dsh", "doubao-browser-relay.json");
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return {};
	}
}
/**
* Whether the official page could serve a turn at all right now.
*
* A Chromium alone is not enough: an empty profile opens a signed-out page, and
* every relayed turn would end in a login wall instead of a reply. The cookie
* database is the cheap on-disk evidence that this profile has signed in at
* least once (Chrome keeps it under Default/Network since v96, Default before).
*/
function browserRelayAvailable() {
	try {
		if (findBrowser() === void 0) return false;
		const root = browserProfileDir();
		return existsSync(join(root, "Default", "Network", "Cookies")) || existsSync(join(root, "Default", "Cookies"));
	} catch {
		return false;
	}
}
/** Open the official page so a human can clear the challenge. Returns its URL. */
async function openOfficialChat(port) {
	return (await ensureChatTarget(port ?? config().port ?? DEFAULT_PORT)).url ?? CHAT_URL;
}
/** Read per request so the user can switch the relay without rebuilding. */
function browserRelayEnabled() {
	if (process.env.DSH_DOUBAO_BROWSER_RELAY === "0") return false;
	if (process.env.DSH_DOUBAO_BROWSER_RELAY === "1") return true;
	return config().enabled === true;
}
var Cdp = class Cdp {
	socket;
	nextId = 0;
	pending = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Map();
	constructor(socket) {
		this.socket = socket;
		socket.addEventListener("message", (raw) => {
			const data = raw.data;
			if (typeof data !== "string") return;
			let message;
			try {
				message = JSON.parse(data);
			} catch {
				return;
			}
			if (message.id !== void 0) {
				const pending = this.pending.get(message.id);
				if (pending === void 0) return;
				this.pending.delete(message.id);
				if (message.error !== void 0) pending.reject(new Error(message.error.message ?? "CDP error"));
				else pending.resolve(message.result ?? {});
				return;
			}
			if (message.method === void 0) return;
			for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {});
		});
		socket.addEventListener("error", () => {
			for (const pending of this.pending.values()) pending.reject(/* @__PURE__ */ new Error("CDP socket error"));
			this.pending.clear();
		});
	}
	static async open(url) {
		const socket = openSocket(url);
		if (socket === void 0) throw new Error("this Node build has no global WebSocket");
		await new Promise((resolve, reject) => {
			socket.addEventListener("open", () => resolve());
			socket.addEventListener("error", () => reject(/* @__PURE__ */ new Error("cannot connect to the official browser over CDP")));
		});
		return new Cdp(socket);
	}
	call(method, params = {}) {
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			this.pending.set(id, {
				resolve,
				reject
			});
			this.socket.send(JSON.stringify({
				id,
				method,
				params
			}));
		});
	}
	on(method, listener) {
		const listeners = this.listeners.get(method) ?? /* @__PURE__ */ new Set();
		listeners.add(listener);
		this.listeners.set(method, listeners);
		return () => {
			listeners.delete(listener);
		};
	}
	close() {
		for (const pending of this.pending.values()) pending.reject(/* @__PURE__ */ new Error("CDP socket closed"));
		this.pending.clear();
		this.socket.close();
	}
};
let browserProcess;
let relayQueue = Promise.resolve();
function abortError() {
	const error = /* @__PURE__ */ new Error("The operation was aborted");
	error.name = "AbortError";
	return error;
}
function throwIfAborted(signal) {
	if (signal?.aborted === true) throw abortError();
}
const sleep = (ms, signal) => new Promise((resolve, reject) => {
	throwIfAborted(signal);
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", aborted);
		resolve();
	}, ms);
	const aborted = () => {
		clearTimeout(timer);
		reject(abortError());
	};
	signal?.addEventListener("abort", aborted, { once: true });
});
/** Race an external operation against cancellation and always detach the listener. */
async function withAbort(operation, signal) {
	throwIfAborted(signal);
	if (signal === void 0) return operation;
	let listener;
	const cancelled = new Promise((_, reject) => {
		listener = () => reject(abortError());
		signal.addEventListener("abort", listener, { once: true });
	});
	try {
		return await Promise.race([operation, cancelled]);
	} finally {
		if (listener !== void 0) signal.removeEventListener("abort", listener);
	}
}
function debug(message) {
	if (process.env.DSH_DOUBAO_RELAY_DEBUG !== "1") return;
	try {
		appendFileSync(join(homeDir(), ".dsh", "doubao-relay-debug.log"), `${(/* @__PURE__ */ new Date()).toISOString()} ${message}\n`);
	} catch {}
}
async function listTargets(port) {
	const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
	if (!response.ok) throw new Error(`CDP target list failed: HTTP ${response.status}`);
	return await response.json();
}
async function ensureChatTarget(port, signal) {
	throwIfAborted(signal);
	const find = async () => {
		return (await listTargets(port)).find((target) => target.type === "page" && target.url?.includes("doubao.com"));
	};
	try {
		const existing = await withAbort(find(), signal);
		if (existing?.webSocketDebuggerUrl) return existing;
	} catch (error) {
		throwIfAborted(signal);
	}
	if (browserProcess === void 0) {
		throwIfAborted(signal);
		const executable = findBrowser();
		if (executable === void 0) throw new Error("找不到 Chrome 或 Edge，无法启动官方浏览器");
		const child = spawn(executable, [
			`--remote-debugging-port=${port}`,
			`--user-data-dir=${browserProfileDir()}`,
			"--no-first-run",
			"--no-default-browser-check",
			CHAT_URL
		], { stdio: "ignore" });
		browserProcess = child;
		/**
		* Forget the handle when its process is gone.
		*
		* Without this the module keeps a dead ChildProcess forever: every later
		* relayed turn sees `browserProcess !== undefined`, skips the launch, and
		* polls a port nothing listens on — the browser fallback stayed broken until
		* the HOST restarted, long after the user reopened their browser.
		*/
		const forget = () => {
			if (browserProcess === child) browserProcess = void 0;
		};
		child.once("exit", forget);
		child.once("error", forget);
		child.unref();
	}
	const deadline = Date.now() + 2e4;
	while (Date.now() < deadline) {
		try {
			const target = await withAbort(find(), signal);
			if (target?.webSocketDebuggerUrl) return target;
		} catch (error) {
			throwIfAborted(signal);
		}
		await sleep(400, signal);
	}
	throw new Error("官方浏览器调试端口未就绪；如果扫码浏览器已打开，请先关闭它再重试");
}
async function waitForComposer(cdp, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await cdp.call("Runtime.evaluate", {
			expression: `(() => {
        const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]')
        if (!el) return false
        el.focus()
        return true
      })()`,
			returnByValue: true
		})).result?.value === true) return;
		await sleep(400);
	}
	throw new Error("官方页面没有找到对话输入框");
}
/**
* Submit through the page's own composer and capture the response it creates.
*
* The body is handed back as a LIVE stream, not a finished buffer. A relayed turn
* measured 14–18 s, and buffering every byte until the terminal SSE event meant
* the client stared at an empty bubble for all of it — the single largest
* interaction cost of this path. Headers are still awaited first: they carry the
* status and content type the caller validates before reading.
*/
async function relayOnce(prompt, options) {
	const cfg = config();
	const port = options.port ?? cfg.port ?? DEFAULT_PORT;
	const timeoutMs = options.timeoutMs ?? cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const target = await ensureChatTarget(port, options.signal);
	if (!target.webSocketDebuggerUrl) throw new Error("官方页面没有 CDP 地址");
	const cdp = await Cdp.open(target.webSocketDebuggerUrl);
	let timer;
	let abortListener;
	let requestId;
	let streamHandle;
	let status = 200;
	let statusText = "";
	let headers = {};
	let controller;
	let closed = false;
	let releaseFinished = () => {};
	const finished = new Promise((resolve) => {
		releaseFinished = resolve;
	});
	/**
	* Backpressure gate for the CDP body pump.
	*
	* WHY. `IO.read` is a PULL api, but the pump below used to loop without
	* ever asking whether anyone downstream had consumed what it already
	* enqueued: a slow consumer (a paused Harness write, a client on a thin
	* link) left every 64 KiB chunk parked inside the ReadableStream, and the
	* page kept producing. The chat sink bounds the same situation at 4 MiB
	* via `maxQueuedBytes`, so the relay was the one path where a stalled
	* reader grew memory without limit.
	*
	* Now the pump parks on `desiredSize <= 0` until `pull` asks for more,
	* which is exactly the discipline the sink applies to its own queue.
	*/
	let wantMore;
	let wantMoreArmed = false;
	const waitForPull = () => {
		if (closed) return Promise.resolve();
		return new Promise((resolve) => {
			wantMore = resolve;
			wantMoreArmed = true;
		});
	};
	/** Release a parked pump; also called from `cleanup` so it never hangs. */
	const signalPull = () => {
		if (!wantMoreArmed) return;
		wantMoreArmed = false;
		const resolve = wantMore;
		wantMore = void 0;
		resolve?.();
	};
	/** Close everything exactly once: the socket, the page stream, and the timer. */
	const cleanup = () => {
		if (closed) return;
		closed = true;
		if (timer !== void 0) clearTimeout(timer);
		if (abortListener !== void 0 && options.signal !== void 0) options.signal.removeEventListener("abort", abortListener);
		if (streamHandle !== void 0) cdp.call("IO.close", { handle: streamHandle }).catch(() => {});
		try {
			cdp.close();
		} catch {}
		signalPull();
		releaseFinished();
	};
	let headersReady;
	let headersFailed;
	const headersSeen = new Promise((resolve, reject) => {
		headersReady = resolve;
		headersFailed = reject;
	});
	/** Terminal for this attempt, whichever half is live when it happens. */
	const failTurn = (error) => {
		if (closed) return;
		debug(`fail ${error.message}`);
		if (controller !== void 0) try {
			controller.error(error);
		} catch {}
		else headersFailed?.(error);
		cleanup();
	};
	cdp.on("Fetch.requestPaused", (params) => {
		if (requestId !== void 0) return;
		requestId = String(params.requestId ?? "");
		status = typeof params.responseStatusCode === "number" ? params.responseStatusCode : 200;
		statusText = typeof params.responseStatusText === "string" ? params.responseStatusText : "";
		const rawHeaders = params.responseHeaders;
		if (Array.isArray(rawHeaders)) {
			for (const header of rawHeaders) if (header && typeof header.name === "string" && typeof header.value === "string") headers[header.name] = header.value;
		} else if (rawHeaders && typeof rawHeaders === "object") headers = rawHeaders;
		debug(`paused request=${requestId} status=${status}`);
		headersReady?.();
	});
	cdp.on("Network.loadingFailed", (params) => {
		if (String(params.requestId ?? "") !== requestId) return;
		failTurn(/* @__PURE__ */ new Error(`官方浏览器请求失败：${String(params.errorText ?? "unknown")}`));
	});
	/** Pull the page's SSE bytes and forward them as Chromium produces them. */
	const pump = async () => {
		try {
			const taken = await cdp.call("Fetch.takeResponseBodyAsStream", { requestId });
			streamHandle = typeof taken.stream === "string" ? taken.stream : void 0;
			debug(`take stream=${String(taken.stream ?? "(none)")}`);
			if (streamHandle === void 0) throw new Error("CDP returned no response stream handle");
			let terminalTail = "";
			while (!closed) {
				const chunk = await cdp.call("IO.read", {
					handle: streamHandle,
					size: 65536
				});
				if (closed) return;
				const encoded = chunk.base64Encoded === true;
				const data = typeof chunk.data === "string" ? chunk.data : "";
				const bytes = Buffer.from(data, encoded ? "base64" : "utf8");
				if (bytes.length > 0) {
					controller?.enqueue(new Uint8Array(bytes));
					terminalTail = (terminalTail + bytes.toString("utf8")).slice(-500);
					if ((controller?.desiredSize ?? 1) <= 0) await waitForPull();
					if (closed) return;
				}
				const terminal = chunk.eof === true || /event:\s*(?:SSE_REPLY_END|STREAM_ERROR)/.test(terminalTail);
				debug(`chunk bytes=${bytes.length} eof=${String(chunk.eof === true)} terminal=${terminal}`);
				if (terminal) {
					try {
						controller?.close();
					} catch {}
					cleanup();
					return;
				}
			}
		} catch (error) {
			failTurn(error);
		}
	};
	try {
		await cdp.call("Page.enable");
	} catch (error) {
		cleanup();
		throw error;
	}
	cdp.call("Fetch.enable", { patterns: [{
		urlPattern: "*://www.doubao.com/chat/completion*",
		requestStage: "Response"
	}] }).catch((error) => failTurn(error));
	timer = setTimeout(() => failTurn(/* @__PURE__ */ new Error("官方浏览器回复超时")), timeoutMs);
	if (options.signal !== void 0) {
		abortListener = () => {
			const error = /* @__PURE__ */ new Error("The operation was aborted");
			error.name = "AbortError";
			failTurn(error);
		};
		options.signal.addEventListener("abort", abortListener, { once: true });
	}
	(async () => {
		try {
			const location = await cdp.call("Runtime.evaluate", {
				expression: "location.href",
				returnByValue: true
			}).catch(() => void 0);
			if (!String((location?.result)?.value ?? "").startsWith(CHAT_URL)) await cdp.call("Page.navigate", { url: CHAT_URL });
			await waitForComposer(cdp, Math.min(timeoutMs, 2e4));
			await cdp.call("Input.insertText", { text: prompt });
			for (const type of ["keyDown", "keyUp"]) await cdp.call("Input.dispatchKeyEvent", {
				type,
				key: "Enter",
				code: "Enter",
				windowsVirtualKeyCode: 13,
				nativeVirtualKeyCode: 13,
				text: type === "keyDown" ? "\r" : ""
			});
		} catch (error) {
			failTurn(error);
		}
	})();
	try {
		await headersSeen;
	} catch (error) {
		cleanup();
		throw error;
	}
	if (closed) throw new Error("官方浏览器回复超时");
	const body = new ReadableStream({
		start(streamController) {
			controller = streamController;
			pump();
		},
		pull() {
			signalPull();
		},
		cancel() {
			cleanup();
		}
	});
	return {
		response: new Response(body, {
			status,
			statusText,
			headers
		}),
		finished
	};
}
const UPLOAD_PATH = "/upload/v1/";
/**
* Upload one image through the official page, and return Doubao's resource uri.
*
* WHY THE PAGE AND NOT fetch(): `/alice/resource/prepare_upload` hands back an STS
* triple, but the web client does NOT sign the object-store request with it. It
* sends `Authorization: SpaceKey/<service>/1/:version:v2:<jwt>` where the JWT is
* HS256-signed over a payload whose `accessKey` is the literal string
* `fake_access_key` and whose `fileInfos[].oidKey` is the file's own object key.
* That token is minted server-side per file, so it cannot be reproduced offline:
* every STS-derived signature (TOS4, Volcengine HMAC, bearer) is rejected. Driving
* the page's own uploader is therefore the only correct implementation, not a
* workaround.
*
* A synthetic ClipboardEvent is ignored by the app (it checks `isTrusted`), while
* `Input.dispatchDragEvent` with a real path IS a trusted user drop and makes the
* page run its uploader exactly as if the user had dragged the file in.
*/
async function uploadImageOnce(bytes, extension, options, target) {
	throwIfAborted(options.signal);
	const timeoutMs = options.timeoutMs ?? config().timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!target.webSocketDebuggerUrl) throw new Error("官方页面没有 CDP 地址");
	const cdp = await withAbort(Cdp.open(target.webSocketDebuggerUrl), options.signal);
	const file = join(tmpdir(), `dsh-doubao-image-${Date.now()}-${randomUUID()}.${extension}`);
	const call = (method, params = {}) => withAbort(cdp.call(method, params), options.signal);
	let off = () => {};
	try {
		writeFileSync(file, bytes);
		await call("Network.enable");
		await call("Runtime.enable");
		let dropped = false;
		let pending;
		let uploaded;
		let failure;
		const listeners = [
			cdp.on("Network.requestWillBeSent", ({ requestId, request }) => {
				if (!dropped || pending || typeof requestId !== "string") return;
				const { method, url } = request;
				if (method !== "POST" && method !== "PUT" || !url || !URL.canParse(url)) return;
				const path = new URL(url).pathname;
				if (!path.startsWith(UPLOAD_PATH)) return;
				const uri = path.slice(11);
				if (uri.includes("/")) pending = {
					id: requestId,
					uri
				};
			}),
			cdp.on("Network.responseReceived", ({ requestId, response }) => {
				if (!pending || requestId !== pending.id) return;
				const { status } = response;
				pending.status = status;
				if (status < 200 || status >= 300) failure = `图片上传失败 (HTTP ${status})`;
			}),
			cdp.on("Network.loadingFinished", ({ requestId }) => {
				if (!pending || requestId !== pending.id) return;
				if (pending.status !== void 0 && pending.status >= 200 && pending.status < 300) uploaded = pending.uri;
				else failure ??= "图片上传未收到成功响应";
			}),
			cdp.on("Network.loadingFailed", ({ requestId }) => {
				if (pending && requestId === pending.id) failure ??= "图片上传连接中断";
			})
		];
		off = () => {
			for (const remove of listeners) remove();
		};
		const deadline = Date.now() + timeoutMs;
		let rect;
		while (Date.now() < deadline && rect === void 0) {
			throwIfAborted(options.signal);
			rect = (await call("Runtime.evaluate", {
				expression: `(() => {
          // A cold page can expose a temporary editor before its uploader mounts.
          if (document.readyState !== 'complete' || performance.now() < 5000) return null
          const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]')
          if (!el || !el.isContentEditable) return null
          const r = el.getBoundingClientRect()
          if (!r.width || !r.height) return null
          const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2)
          if (!el.contains(document.elementFromPoint(x, y))) return null
          return { x, y }
        })()`,
				returnByValue: true
			})).result?.value ?? void 0;
			if (rect === void 0) await sleep(400, options.signal);
		}
		if (rect === void 0) throw new Error("官方页面没有找到对话输入框");
		const data = {
			items: [],
			files: [file],
			dragOperationsMask: 1
		};
		for (const type of [
			"dragEnter",
			"dragOver",
			"drop"
		]) {
			if (type === "drop") dropped = true;
			await call("Input.dispatchDragEvent", {
				type,
				x: rect.x,
				y: rect.y,
				data
			});
			await sleep(200, options.signal);
		}
		const startDeadline = Date.now() + 15e3;
		while (Date.now() < deadline && uploaded === void 0 && !failure) {
			if (!pending && Date.now() >= startDeadline) throw new Error("豆包页面未开始上传。请保存草稿并关闭插件专用豆包窗口后重试；如需登录，请先通过插件打开官方页面。");
			await sleep(200, options.signal);
		}
		if (failure) throw new Error(failure);
		if (uploaded === void 0) throw new Error("官方页面没有完成图片上传");
		return { uri: uploaded };
	} finally {
		off();
		try {
			unlinkSync(file);
		} catch {}
		try {
			cdp.close();
		} catch {}
	}
}
function isOfficialPage(target) {
	return target.type === "page" && target.url?.startsWith("https://www.doubao.com/") === true;
}
async function waitForUploadPage(port, signal, matches) {
	const deadline = Date.now() + 2e4;
	while (Date.now() < deadline) {
		throwIfAborted(signal);
		const target = (await listTargets(port).catch(() => [])).find((p) => isOfficialPage(p) && matches(p));
		if (target?.webSocketDebuggerUrl) return target;
		await sleep(250, signal);
	}
	throw new Error("豆包后台上传页未就绪，请通过插件「打开官方页面」检查登录状态后再试");
}
async function withHeadlessUpload(port, signal, send) {
	const executable = findBrowser();
	if (!executable) throw new Error("找不到 Chrome 或 Edge，无法后台上传图片");
	const uploadUrl = `${CHAT_URL}#dsh-upload-${randomUUID()}`;
	const child = spawn(executable, [
		"--headless=new",
		"--window-size=1280,900",
		"--no-first-run",
		"--no-default-browser-check",
		`--remote-debugging-port=${port}`,
		`--user-data-dir=${browserProfileDir()}`,
		uploadUrl
	], {
		stdio: "ignore",
		windowsHide: true
	});
	const stopped = new AbortController();
	const done = new Promise((resolve) => {
		const finish = () => {
			stopped.abort(/* @__PURE__ */ new Error("豆包后台浏览器已退出，请检查专用浏览器是否被占用"));
			resolve();
		};
		child.once("exit", finish);
		child.once("error", finish);
	});
	const active = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
	let control;
	try {
		const target = await waitForUploadPage(port, active, (page) => page.url === uploadUrl);
		active.throwIfAborted();
		control = await Cdp.open(target.webSocketDebuggerUrl);
		return await send(target);
	} finally {
		if (control && !stopped.signal.aborted) {
			await withAbort(control.call("Page.close"), AbortSignal.timeout(1500)).catch(() => {});
			await Promise.race([done, sleep(2e3)]);
		}
		control?.close();
		if (!stopped.signal.aborted) {
			child.kill();
			await Promise.race([done, sleep(1500)]);
		}
	}
}
/** Serialize a page operation against both chats and other upload batches. */
function enqueueRelay(operation) {
	const run = relayQueue.then(operation, operation);
	relayQueue = run.then(() => void 0, () => void 0);
	return run;
}
/**
* Upload one whole turn atomically with respect to the shared composer. Another
* request cannot submit a chat or drop a file between this turn's images.
*/
function uploadImagesViaPage(images, options = {}) {
	return enqueueRelay(async () => {
		if (!images.length) return [];
		const port = options.port ?? config().port ?? DEFAULT_PORT;
		const send = async (target) => {
			const uploaded = [];
			for (const image of images) {
				throwIfAborted(options.signal);
				uploaded.push(await uploadImageOnce(image.bytes, image.extension, options, target));
			}
			return uploaded;
		};
		throwIfAborted(options.signal);
		if (process.env.DSH_DOUBAO_HEADLESS_UPLOAD === "0") return send(await ensureChatTarget(port, options.signal));
		const pages = await listTargets(port).catch((error) => {
			if (error.cause?.code === "ECONNREFUSED") return void 0;
			throw new Error("无法确认豆包浏览器状态，请检查插件专用浏览器后重试");
		});
		throwIfAborted(options.signal);
		if (!pages) return withHeadlessUpload(port, options.signal, send);
		const existing = pages.find(isOfficialPage);
		if (!existing?.webSocketDebuggerUrl) throw new Error("豆包浏览器端口已被占用，请关闭插件专用浏览器后重试");
		const control = await Cdp.open(existing.webSocketDebuggerUrl);
		let id;
		try {
			const result = await control.call("Target.createTarget", {
				url: CHAT_URL,
				background: true
			});
			if (typeof result.targetId !== "string") throw new Error("无法创建豆包后台上传页");
			id = result.targetId;
			return await send(await waitForUploadPage(port, options.signal, (page) => page.id === id));
		} finally {
			if (id) await withAbort(control.call("Target.closeTarget", { targetId: id }), AbortSignal.timeout(2e3)).catch(() => debug("upload tab cleanup failed"));
			control.close();
		}
	});
}
/** Serialize turns: one official page must never submit two turns at once. */
function browserRelayChat(prompt, options = {}) {
	const run = relayQueue.then(() => relayOnce(prompt, options), () => relayOnce(prompt, options));
	relayQueue = run.then((turn) => turn.finished, () => void 0);
	return run.then((turn) => turn.response);
}
//#endregion
//#region src/doubao-tools.ts
/** The fence the model is told to use, and that we parse back. */
const TOOL_FENCE_LANGUAGE = "doubao-tool";
const FENCE_RE = new RegExp(`^\\s*\`\`\`\\s*${TOOL_FENCE_LANGUAGE}\\s*\\r?\\n([\\s\\S]*?)\\r?\\n\\s*\`\`\`\\s*`, "m");
const JSON_FENCE_RE = /(?:^|\r?\n)\s*```\s*json\s*\r?\n([\s\S]*?)\r?\n\s*```\s*/gi;
/**
* Render the tool contract appended to the prompt.
*
* MEASURED, and the reason this reads like a rulebook rather than a suggestion
* (2026-11-02, same task, same model, only the wording changed):
*
*   polite wording  → 0/2 tool calls, and the model answered 「已完成修改：…」
*                     while touching nothing. That is the worst outcome
*                     available: the user believes the file changed.
*   hard wording    → 2/2 tool calls (read first, then edit).
*
* So the rules forbid the failure modes explicitly instead of implying them:
* "never claim completion without a [tool result]", "do not paste code for the
* user to apply themselves", and "your first reply must be a call". A simulation
* has no protocol to fall back on — the prompt is the only enforcement there is,
* and a soft prompt measurably produces the hallucination.
*/
function buildToolContract(tools) {
	if (tools.filter((tool) => tool.type === "function").map((tool) => tool.function?.name).filter((name) => typeof name === "string" && name !== "").length === 0) return "";
	return [
		"",
		"",
		"你是执行型助手，只能通过本次 DSH 请求明确列出的工具操作当前工作区。可用工具：",
		...tools.filter((tool) => tool.type === "function" && typeof tool.function?.name === "string").map((tool) => {
			const fn = tool.function;
			const schema = fn?.parameters === void 0 ? "" : ` — 参数: ${JSON.stringify(fn.parameters)}`;
			const desc = fn?.description === void 0 ? "" : ` — ${fn.description}`;
			return `- ${fn?.name}${desc}${schema}`;
		}),
		"",
		"需要调用工具时，可先用一句话告诉用户当前要做的步骤，然后输出一个代码围栏，语言标记为 doubao-tool，围栏内放恰好一个 JSON 对象：{\"name\":\"<工具名>\",\"arguments\":{...}}。",
		"只调用上面的工具名，不要伪造工具或绕过 DSH 权限。执行结果会以 [tool result] 开头的消息回给你，然后你继续推进。",
		"向用户显示简短进度与操作结果，不输出隐藏的逐步思维链。",
		"",
		"硬性规则：",
		"- 需要文件操作时，先用一句简短进度说明，再调用工具；不要长篇计划或贴代码让用户手工执行。",
		"- 严禁在回复里声称「已完成」「已修改」——除非你真的执行了工具调用并收到 [tool result]。没有结果就等于没做。",
		"- 不要把修改后的代码贴给用户让他自己粘贴；直接调用工具去改。",
		"- 一次只调用一个工具；JSON 必须严格合法（双引号、无注释、无尾逗号）。",
		"- 不要重复刚刚已经做过的调用。",
		"- 每次修改文件之后，先重新读取该文件，再决定下一步；不要凭记忆连续拼接多次改动。",
		"- 全部完成后，用下列格式说明你做了什么（不要只说「已修改」）：",
		"  **改了哪个文件** → 具体改了什么（哪个函数/哪一行），为什么这么改。",
		"  报告新增/删除行数时，必须引用工具结果中的 diff 或统计；没有数据就明确写「工具未提供」，不能估算。",
		"  如果有多处改动，逐条列出。"
	].join("\n");
}
/**
* Split a model reply into tool calls and the text the user should see.
*
* The fence is REMOVED from the visible text: a tool call is not prose, and
* leaving it in would show the user JSON they never asked to read.
*
* Malformed JSON inside a fence is dropped rather than thrown — the caller still
* has the remaining text, and a hard failure here would turn a half-good answer
* into an error.
*/
function parseToolCalls(text, declaredTools, makeId = (i) => "call_" + Date.now() + "_" + i) {
	const calls = [];
	let rejectedCalls = false;
	let rest = text;
	for (;;) {
		const match = FENCE_RE.exec(rest);
		if (match === null) break;
		const raw = (match[1] ?? "").trim();
		rest = (rest.slice(0, match.index) + rest.slice(match.index + match[0].length)).trim();
		const parsed = parseCallJsonList(raw, false, declaredTools);
		rejectedCalls ||= parsed.rejected;
		for (const call of parsed.calls) calls.push({
			id: makeId(calls.length),
			...call
		});
	}
	if (calls.length === 0 && rest.includes("```")) rest = rest.replace(JSON_FENCE_RE, (fullMatch, body) => {
		const parsed = parseCallJsonList((body ?? "").trim(), true, declaredTools);
		if (parsed.calls.length === 0 && !parsed.rejected) return fullMatch;
		rejectedCalls ||= parsed.rejected;
		for (const call of parsed.calls) calls.push({
			id: makeId(calls.length),
			...call
		});
		return "";
	}).trim();
	const cleanText = rejectedCalls ? [rest, "工具调用未执行：调用未在本次 DSH 工具列表中，或参数不符合声明。"].filter(Boolean).join("\n\n") : rest;
	return {
		calls: dedupeCalls(calls),
		text: cleanText,
		rejectedCalls
	};
}
/** Parse one fence body and enforce the current request's tool allow-list. */
function parseCallJsonList(raw, strictKeys, declaredTools) {
	let value;
	try {
		value = JSON.parse(raw);
	} catch {
		return {
			calls: [],
			rejected: !strictKeys
		};
	}
	const items = Array.isArray(value) ? value : [value];
	const calls = [];
	let rejected = false;
	for (const item of items) {
		const single = parseSingleCallObject(item, strictKeys);
		if (single === void 0) {
			rejected ||= !strictKeys;
			continue;
		}
		const declared = declaredTools.find((tool) => tool.type === "function" && tool.function?.name === single.name);
		if (declared === void 0) {
			rejected = true;
			continue;
		}
		let args;
		try {
			args = JSON.parse(single.arguments);
		} catch {
			rejected = true;
			continue;
		}
		if (!isJsonObject(args) || !matchesDeclaredSchema(declared.function?.parameters, args)) {
			rejected = true;
			continue;
		}
		calls.push({
			name: single.name,
			arguments: JSON.stringify(args)
		});
	}
	return {
		calls,
		rejected
	};
}
function parseSingleCallObject(value, strictKeys = false) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return void 0;
	const outer = value;
	const record = outer.function !== null && typeof outer.function === "object" && !Array.isArray(outer.function) ? outer.function : outer;
	if (strictKeys && !("name" in record && ("arguments" in record || "params" in record))) return;
	const name = record.name ?? record.tool ?? record.function;
	if (typeof name !== "string" || name === "") return void 0;
	const args = record.arguments ?? record.params ?? record.input ?? {};
	let parsedArgs = args;
	if (typeof args === "string") try {
		parsedArgs = JSON.parse(args);
	} catch {
		return;
	}
	if (!isJsonObject(parsedArgs)) return void 0;
	return {
		name,
		arguments: JSON.stringify(parsedArgs)
	};
}
function isJsonObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
/**
* Validate the common JSON-Schema subset used for tool parameters. DSH remains
* the final execution/permission gate; this prevents the model bridge from
* handing an undeclared function or obviously invalid object to that gate.
*/
function matchesDeclaredSchema(schema, value, depth = 0) {
	if (schema === void 0) return isJsonObject(value);
	if (depth > 24) return false;
	const typeMatches = (type) => {
		if (typeof type !== "string") return true;
		switch (type) {
			case "object": return isJsonObject(value);
			case "array": return Array.isArray(value);
			case "string": return typeof value === "string";
			case "number": return typeof value === "number" && Number.isFinite(value);
			case "integer": return typeof value === "number" && Number.isInteger(value);
			case "boolean": return typeof value === "boolean";
			case "null": return value === null;
			default: return false;
		}
	};
	const type = schema.type;
	if (Array.isArray(type) ? !type.some(typeMatches) : !typeMatches(type)) return false;
	if ("const" in schema && !jsonDeepEqual(value, schema.const)) return false;
	if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => jsonDeepEqual(value, candidate))) return false;
	if (isJsonObject(value)) {
		const properties = isJsonObject(schema.properties) ? schema.properties : {};
		if ((Array.isArray(schema.required) ? schema.required : []).some((key) => typeof key !== "string" || !(key in value))) return false;
		if (typeof schema.minProperties === "number" && Object.keys(value).length < schema.minProperties) return false;
		if (typeof schema.maxProperties === "number" && Object.keys(value).length > schema.maxProperties) return false;
		for (const [key, child] of Object.entries(value)) if (key in properties) {
			const childSchema = properties[key];
			if (isJsonObject(childSchema) && !matchesDeclaredSchema(childSchema, child, depth + 1)) return false;
		} else if (schema.additionalProperties === false) return false;
		else if (isJsonObject(schema.additionalProperties) && !matchesDeclaredSchema(schema.additionalProperties, child, depth + 1)) return false;
	}
	if (Array.isArray(value)) {
		if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
		if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
		if (isJsonObject(schema.items) && value.some((item) => !matchesDeclaredSchema(schema.items, item, depth + 1))) return false;
	}
	if (typeof value === "string") {
		if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
		if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
	}
	if (typeof value === "number") {
		if (typeof schema.minimum === "number" && value < schema.minimum) return false;
		if (typeof schema.maximum === "number" && value > schema.maximum) return false;
		if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return false;
		if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return false;
	}
	if (Array.isArray(schema.allOf) && !schema.allOf.every((part) => !isJsonObject(part) || matchesDeclaredSchema(part, value, depth + 1))) return false;
	if (Array.isArray(schema.anyOf) && !schema.anyOf.some((part) => isJsonObject(part) && matchesDeclaredSchema(part, value, depth + 1))) return false;
	if (Array.isArray(schema.oneOf) && schema.oneOf.filter((part) => isJsonObject(part) && matchesDeclaredSchema(part, value, depth + 1)).length !== 1) return false;
	return true;
}
function jsonDeepEqual(left, right) {
	if (left === right) return true;
	if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((value, index) => jsonDeepEqual(value, right[index]));
	if (isJsonObject(left) && isJsonObject(right)) {
		const leftKeys = Object.keys(left).sort();
		const rightKeys = Object.keys(right).sort();
		return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && jsonDeepEqual(left[key], right[key]));
	}
	return false;
}
/**
* Drop calls repeated within the same reply.
*
* The model occasionally emits the same call twice in one turn; executing it
* twice is at best wasteful and at worst destructive (a second write of the
* same file with different content).
*/
/**
* Build a `run_code` program that performs the task's filesystem operations.
*
* Only the operations the mapper already understands reach this function, and
* every path has passed `normalizePath` (relative, no traversal), so the program
* it emits cannot touch anything outside the session workspace. Returns
* `undefined` when the operations cannot be expressed — the caller then falls
* through to the per-tool branches or refuses the turn.
*/
function buildRunCodeProgram(operations, normalizePath, types) {
	const lines = [];
	for (const operation of operations) {
		const type = operation.type;
		const path = normalizePath(operation.path);
		if (path === void 0) return void 0;
		const quoted = JSON.stringify(path);
		if (type === "ensure_dir") lines.push("  await fs.mkdir(" + quoted + ", { recursive: true })");
		else if (type === "ensure_file") {
			lines.push("  await fs.mkdir(path.dirname(" + quoted + "), { recursive: true })");
			lines.push("  await fs.appendFile(" + quoted + ", '')");
		} else if (type === "write_file" || type === "write") {
			if (typeof operation.content !== "string") return void 0;
			if (operation.mode !== void 0 && operation.mode !== "replace" && operation.mode !== "append") return void 0;
			lines.push("  await fs.mkdir(path.dirname(" + quoted + "), { recursive: true })");
			const verb = operation.mode === "append" ? "appendFile" : "writeFile";
			lines.push("  await fs." + verb + "(" + quoted + ", " + JSON.stringify(operation.content) + ", 'utf8')");
		} else if (type === "append_file") {
			if (typeof operation.content !== "string") return void 0;
			lines.push("  await fs.mkdir(path.dirname(" + quoted + "), { recursive: true })");
			lines.push("  await fs.appendFile(" + quoted + ", " + JSON.stringify(operation.content) + ", 'utf8')");
		} else return void 0;
	}
	if (lines.length === 0) return void 0;
	return [
		"const fs = await import(\"node:fs/promises\")",
		"const path = await import(\"node:path\")",
		"await (async () => {",
		...lines,
		"})()",
		"return { ok: true, performed: " + JSON.stringify(operations.map((operation) => String(operation.type) + " " + String(operation.path))) + " }"
	].join("\n");
}
/**
* Convert a conservative subset of task-local filesystem operations into
* functions declared by this DSH request. This helper never accesses disk.
*/
function taskWorkspaceOperationsToDshCalls(input, declaredTools) {
	if (!isJsonObject(input) || !Array.isArray(input.operations) || input.operations.length === 0) return {
		calls: [],
		reason: "任务操作格式无效或为空。"
	};
	if (input.operations.length > 64) return {
		calls: [],
		reason: "单次任务操作数量超过桥接上限。"
	};
	const operations = input.operations.filter(isJsonObject);
	if (operations.length !== input.operations.length) return {
		calls: [],
		reason: "任务操作包含无效项目。"
	};
	const normalizePath = (value) => {
		if (typeof value !== "string" || value.length === 0 || value.length > 1024 || value.includes(String.fromCharCode(0))) return void 0;
		const slashes = value.split(String.fromCharCode(92)).join("/");
		if (slashes.startsWith("/") || /^[A-Za-z]:/.test(slashes)) return void 0;
		const parts = slashes.split("/").filter((part) => part !== "" && part !== ".");
		if (parts.length === 0 || parts.some((part) => part === "..")) return void 0;
		return parts.join("/");
	};
	const q = String.fromCharCode(39);
	const shellQuote = (value) => q + value.split(q).join("'\\''") + q;
	const allowed = (names) => declaredTools.filter((tool) => tool.type === "function" && names.includes(tool.function?.name ?? ""));
	const validate = (tool, args) => {
		const name = tool.function?.name;
		if (!name) return void 0;
		return parseToolCalls(String.fromCharCode(96).repeat(3) + "doubao-tool\n" + JSON.stringify({
			name,
			arguments: args
		}) + String.fromCharCode(10) + String.fromCharCode(96).repeat(3), declaredTools).calls[0];
	};
	const types = operations.map((operation) => operation.type);
	/**
	* PTC turns declare ONE tool: `run_code`. A task turn still dispatches plain
	* filesystem commands, so without this branch every such turn would have to be
	* refused — which is exactly what LOCAL_EXECUTION_UNAVAILABLE was reporting.
	* The program is built from the operations, never from model-supplied text, so
	* the same allow-list and path normalisation above still govern it.
	*/
	const runCodeTool = allowed(["run_code"])[0];
	if (runCodeTool !== void 0) {
		const code = buildRunCodeProgram(operations, normalizePath, types);
		if (code !== void 0) {
			const props = isJsonObject(runCodeTool.function?.parameters?.properties) ? runCodeTool.function.parameters.properties : {};
			const args = { code };
			if ("description" in props) args.description = "在当前 DSH 工作区执行工作任务下发的文件操作";
			const call = validate(runCodeTool, args);
			if (call) return { calls: [call] };
		}
	}
	if (types.every((type) => type === "ensure_dir" || type === "ensure_file")) {
		const commands = [];
		for (const operation of operations) {
			const path = normalizePath(operation.path);
			if (!path) return {
				calls: [],
				reason: "目录/文件路径不是相对工作区路径。"
			};
			if (operation.type === "ensure_dir") commands.push("mkdir -p -- " + shellQuote(path));
			else {
				const slashAt = path.lastIndexOf("/");
				const parent = slashAt < 0 ? "" : path.slice(0, slashAt);
				if (parent) commands.push("mkdir -p -- " + shellQuote(parent));
				commands.push("touch -- " + shellQuote(path));
			}
		}
		const command = commands.join(" && ");
		if (command.length > 16e3) return {
			calls: [],
			reason: "目录/文件初始化超过桥接上限。"
		};
		for (const tool of allowed([
			"ops_bash",
			"bash",
			"run_command",
			"shell",
			"execute_command",
			"terminal"
		])) {
			const props = isJsonObject(tool.function?.parameters?.properties) ? tool.function.parameters.properties : {};
			const args = { ["command" in props ? "command" : "cmd" in props ? "cmd" : "command"]: command };
			if ("description" in props) args.description = "在当前 DSH 工作区创建任务所需目录或空文件";
			const call = validate(tool, args);
			if (call) return { calls: [call] };
		}
		return {
			calls: [],
			reason: "当前 DSH 请求没有声明 Bash 工作区工具。"
		};
	}
	if (operations.length === 1 && (types[0] === "write_file" || types[0] === "write")) {
		const operation = operations[0];
		const path = normalizePath(operation.path);
		if (!path || typeof operation.content !== "string") return {
			calls: [],
			reason: "写文件路径或内容格式无效。"
		};
		if (operation.mode !== void 0 && operation.mode !== "replace") return {
			calls: [],
			reason: "当前桥接只支持 replace 写入模式。"
		};
		for (const tool of allowed([
			"write_file",
			"write",
			"ops_write_file",
			"create_file"
		])) {
			const props = isJsonObject(tool.function?.parameters?.properties) ? tool.function.parameters.properties : {};
			const args = {
				["file_path" in props || tool.function?.name === "write" ? "file_path" : "path"]: path,
				content: operation.content
			};
			if ("mode" in props && operation.mode !== void 0) args.mode = operation.mode;
			if ("revision" in props && operation.revision !== void 0) args.revision = operation.revision;
			const call = validate(tool, args);
			if (call) return { calls: [call] };
		}
		return {
			calls: [],
			reason: "当前 DSH 请求没有声明兼容的写文件工具。"
		};
	}
	if (operations.length === 1 && types[0] === "append_file") {
		const operation = operations[0];
		const path = normalizePath(operation.path);
		if (!path || typeof operation.content !== "string") return {
			calls: [],
			reason: "追加文件路径或内容格式无效。"
		};
		for (const tool of allowed([
			"append_file",
			"edit_file",
			"write_file"
		])) {
			const props = isJsonObject(tool.function?.parameters?.properties) ? tool.function.parameters.properties : {};
			if (!("append" in props) && !("mode" in props) && tool.function?.name !== "append_file") continue;
			const args = {
				["file_path" in props || tool.function?.name === "edit_file" ? "file_path" : "path"]: path,
				content: operation.content
			};
			if ("append" in props) args.append = true;
			else if ("mode" in props) args.mode = "append";
			const call = validate(tool, args);
			if (call) return { calls: [call] };
		}
		return {
			calls: [],
			reason: "当前 DSH 请求没有声明支持追加语义的写文件工具。"
		};
	}
	return {
		calls: [],
		reason: "这组工作任务操作不属于已支持的安全映射。"
	};
}
function dedupeCalls(calls) {
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const call of calls) {
		const key = `${call.name}\u0000${call.arguments}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(call);
	}
	return out;
}
/**
* Fold a tool result into the flattened prompt.
*
* Doubao's endpoint takes one text block, so the OpenAI `role: "tool"` message
* has to become text. The `[tool result]` prefix is what the contract above
* promises, and it is what the probe measured against.
*/
function toolResultAsText(name, content) {
	const body = typeof content === "string" ? content : JSON.stringify(content ?? "");
	return `[tool result] ${name === void 0 ? "" : `${name}: `}${body}`;
}
//#endregion
//#region src/doubao-upstream.ts
/**
* Doubao upstream client.
*
* Endpoint: POST https://www.doubao.com/chat/completion
*
* Three request details decide whether the call succeeds or is challenged with
* a slider CAPTCHA (verified in M2 — getting any of them wrong silently turns a
* working session into `710022004 rate limited`):
*
*   1. User-Agent must carry the `SamanthaDoubao/<version>` suffix.
*   2. Referer must be the `chrome://doubao-chat/` scheme, NOT an https URL.
*   3. sec-ch-ua must use the real client-hints brand string.
*
* No `a_bogus` signature is required; the server accepts a cookie-authenticated
* request without it.
*
* The response is a ByteDance-specific streaming variant, NOT standard SSE.
* Frames are three lines — `id:`, `event:`, `data:` — followed by a blank
* line, so a generic `data:`-only SSE parser silently drops everything.
*/
const CHAT_ENDPOINT = "https://www.doubao.com/chat/completion";
const QUOTA_ENDPOINT = "https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/";
const ACCOUNT_ENDPOINT = "https://www.doubao.com/passport/account/info/v2/";
const TOOL_LOCAL_ACK_ENDPOINT = "https://www.doubao.com/alice/office/tool_local/msg/ack";
const TOOL_LOCAL_UPLOAD_ENDPOINT = "https://www.doubao.com/alice/office/tool_local/upload_command_result";
const TOOL_LOCAL_COMPLETE_ENDPOINT = "https://www.doubao.com/alice/office/tool_local/msg/complete";
const ACTION_BAR_BRIEF_LIST_ENDPOINT = "https://www.doubao.com/alice/slot/action_bar_v3/brief_list";
const BREAK_STREAM_ENDPOINT = "https://www.doubao.com/im/message/break_stream_msg";
/** Own timeout for the fire-and-forget stop; never inherits the turn's signal. */
const STOP_GENERATION_TIMEOUT_MS = 5e3;
/**
* Client version strings. These are the desktop app build this was last
* verified against (M9), and they MOVE with every Doubao release — a newer app
* sends different values here and a very old one will eventually stop being
* accepted. Re-check them whenever Doubao auto-updates; the risk-control layer
* compares them against the session it sees.
*/
const DOUBAO_VERSION = "2.31.4";
const RUNTIME_VERSION = "3.39.0";
/**
* Frozen, non-secret client identity.
*
* These are constant across Doubao sessions and are NOT credentials. Keeping
* them fixed is what makes an external request look like the same install to
* the risk-control layer.
*/
const CLIENT_PARAMS = {
	aid: "582478",
	real_aid: "582478",
	version_code: "20800",
	pc_version: DOUBAO_VERSION,
	device_id: "2697515174213273",
	tea_uuid: "2697515174213273",
	web_id: "7677868049198630415",
	fp: "verify_2697515174213273",
	chromium_version: "147.0.7727.149",
	runtime_version: RUNTIME_VERSION,
	channel: "win",
	language: "zh",
	region: "CN",
	sys_region: "CN",
	tz_name: "Asia/Shanghai",
	pkg_type: "release_version",
	client_platform: "pc_client",
	device_platform: "web",
	doubao_device_platform: "desktop",
	web_platform: "desktop",
	samantha_web: "1",
	"use-olympus-account": "1"
};
let cachedBrowserFingerprint;
/** Warn at most once per process about a missing web identity. */
let warnedMissingFingerprint = false;
function browserFingerprint() {
	if (cachedBrowserFingerprint !== void 0) return cachedBrowserFingerprint;
	try {
		const path = join(homeDir(), ".dsh", "doubao-browser-fingerprint.json");
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		cachedBrowserFingerprint = parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		cachedBrowserFingerprint = null;
	}
	return cachedBrowserFingerprint;
}
function clientParam(name) {
	return browserFingerprint()?.query?.[name] ?? CLIENT_PARAMS[name];
}
/** The default Doubao assistant; content routing means the model is chosen server-side. */
const DEFAULT_BOT_ID = "7338286299411103781";
/** Headers that make an external request indistinguishable from the app's. */
function buildHeaders(credentials, extra = {}, fingerprint = browserFingerprint()) {
	return {
		"User-Agent": fingerprint?.userAgent ?? `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.31.4`,
		Referer: fingerprint?.referer ?? "chrome://doubao-chat/",
		accept: "*/*",
		"accept-language": "zh-CN,zh;q=0.9",
		"sec-ch-ua": fingerprint?.secChUa ?? "\"Chromium\";v=\"147\", \"Not.A/Brand\";v=\"8\"",
		"sec-ch-ua-mobile": "?0",
		"sec-ch-ua-platform": "\"Windows\"",
		"sec-fetch-dest": "empty",
		"sec-fetch-mode": "cors",
		"sec-fetch-site": "same-origin",
		"agw-js-conv": "str",
		"x-flow-trace": `${randomUUID().replace(/-/g, "")}-${randomUUID().replace(/-/g, "")}-01`,
		"last-event-id": "undefined",
		cookie: applyRenewals(credentials.header),
		...extra
	};
}
function buildQueryUrl(endpoint, msToken, fingerprint = browserFingerprint()) {
	const base = fingerprint?.query ?? CLIENT_PARAMS;
	const params = new URLSearchParams({
		...base,
		web_tab_id: randomUUID()
	});
	if (msToken) params.set("msToken", msToken);
	return `${endpoint}?${params.toString()}`;
}
var DoubaoUpstreamError = class extends Error {
	code;
	rateLimited;
	httpStatus;
	transport;
	truncated;
	kindHint;
	local;
	constructor(message, code, rateLimited = false, meta = {}) {
		super(message);
		this.code = code;
		this.rateLimited = rateLimited;
		this.name = "DoubaoUpstreamError";
		this.httpStatus = meta.httpStatus;
		this.transport = meta.transport === true;
		this.truncated = meta.truncated === true;
		this.kindHint = meta.kind;
		this.local = meta.local === true;
	}
};
/**
* Stable-per-process id that rides along as `client_env_id`.
*
* The client generates one per app environment; ours is per host process so a
* restart looks like a new environment, which is exactly what it is.
*/
const CLIENT_ENV_ID = randomUUID();
/** Whether a request asks for local-PC task mode. Default: OFF — see below. */
function taskModeEnabled(options) {
	if (options.taskMode !== void 0) return options.taskMode;
	if (isTaskModel(options.modelKey)) return true;
	const flag = process.env.DSH_DOUBAO_TASK;
	return flag === void 0 ? false : /^(1|true|on|yes)$/i.test(flag.trim());
}
/** The directory this machine declares to the task runtime. */
function taskWorkspaceOf(options) {
	return options.workspace ?? process.env.DSH_DOUBAO_WORKSPACE ?? process.cwd();
}
/**
* Build `ext.general_task_param` — the field that makes a turn a 工作任务.
*
* Transcribed field-for-field from a real 「工作任务 · 本地电脑」 request the
* desktop client sent on 2026-09-15 (recovered from the app's own IndexedDB
* message store), then reduced to what is portable:
*
*   thread_local_message_id  the local message id being submitted
*   client_option            the workspace and the sandbox/authorisation policy
*   runtime_type             2 — Local_PC; the cloud VM would be 1
*   agent_task_param         the same facts again, device-side
*   agent_task_param_change  all false: nothing is being switched mid-thread
*
* Paths are computed from THIS machine rather than copied, because the cloud
* plans against them: a workspace that does not exist here would make the task
* fail inside the runtime instead of at submit time. `local_device_id` and
* `local_app_id` reuse the frozen client identity already in {@link CLIENT_PARAMS}
* — the captured request carries the same two values, so they are the same
* install identity and not per-request state.
*/
function buildGeneralTaskParam(localMessageId, workspace, prompt, project) {
	const userData = findDoubaoUserDataDir();
	const agentWorkspace = userData === void 0 ? join(tmpdir(), "dsh-doubao-agent-workspace") : join(userData, "Default", ".doubao", "agent_mode", "workspace");
	const taskInput = prompt === void 0 ? void 0 : JSON.stringify({
		text: prompt,
		files: [],
		skills: [],
		...project === void 0 ? {} : {
			agents_md: {
				files: [],
				state: 2
			},
			project_context: {
				project_id: project.projectId,
				project_name: project.projectName ?? "",
				projectUserRole: "owner",
				folders: []
			}
		}
	});
	return {
		thread_local_message_id: [localMessageId],
		client_option: {
			shared_folder_path: [workspace, agentWorkspace],
			enable_sandbox: true,
			os: process.platform === "win32" ? "Windows" : process.platform,
			client_env_id: CLIENT_ENV_ID,
			sandbox_id: `route-${randomUUID()}`,
			workspace,
			agent_workspace: {
				agent_workspace: agentWorkspace,
				local_skill_paths: [join(homedir(), "Doubao", "skills"), join(homedir(), ".agents", "skills")]
			},
			sandbox_auth_type: 2
		},
		runtime_type: 2,
		need_modify_conversation: false,
		agent_task_param: {
			runtime_type: 2,
			device_name: hostname(),
			workspace,
			local_device_id: clientParam("device_id"),
			local_app_id: clientParam("aid"),
			sandbox_auth_type: 2
		},
		agent_task_param_change: {
			runtime_changed: false,
			device_changed: false,
			sandbox_auth_type_changed: false
		},
		...project === void 0 ? {} : {
			project_id: project.projectId,
			project_version: "0"
		},
		...taskInput === void 0 ? {} : { task_input_json: taskInput }
	};
}
/**
* Build the request body Doubao's chat endpoint expects.
*
* The model and the reasoning effort are each written at TWO locations, because
* that is what the app does and what upstream reads. Writing only one is
* silently ignored — the request succeeds and the answer comes from whatever
* the server last used.
*
* `general_task_param` is deliberately absent: it carries the desktop app's
* local sandbox and workspace paths, none of which apply to an external client,
* and the endpoint has been observed answering correctly without it.
*/
/**
* Add the 「生成图片：」 prefix that Doubao's image skill requires.
*
* The desktop app gets this for free: its `chat_ability.ability_param` carries
* `reply_message_format: "生成图片：%s"`, which rewrites the outgoing text before
* the request leaves. An external client has no such hook, so the same rewrite
* happens here. Without it the server treats the turn as ordinary chat and
* answers with prose instead of drawing.
*
* Deliberately ONLY the prefix: appending extra instructions makes Doubao read
* them as part of the subject and drop the picture entirely (measured).
*/
function withImagePrefix(prompt, options = {}) {
	if (!(options.skill === "imageGen" || options.modelKey === "image-gen")) return prompt;
	if (/^\s*(生成图片|生成一张|画一张|画个|绘制)/.test(prompt)) return prompt;
	return `生成图片：${prompt}`;
}
/**
* Wrap uploaded images into the attachment block the client sends.
*
* Transcribed field-for-field from a request captured on 2026-12-06 with one
* image dropped into the composer: `type: 1` (image), `parse_state: 0`,
* `review_state: 1`, `upload_status: 1`, `progress: 100`. Sending fewer fields
* makes the server accept the block but ignore the attachment, which reads as
* "the model cannot see images" rather than as a malformed request.
*/
function buildAttachmentBlock(images) {
	return {
		block_type: 10052,
		block_id: randomUUID(),
		parent_id: "",
		meta_info: [],
		append_fields: [],
		content: {
			attachment_block: { attachments: images.map((image) => ({
				type: 1,
				identifier: randomUUID(),
				image: {
					name: image.name ?? "image.png",
					uri: image.uri,
					image_ori: {
						url: "",
						width: image.width ?? 0,
						height: image.height ?? 0,
						format: image.format ?? "png",
						url_formats: {}
					}
				},
				parse_state: 0,
				review_state: 1,
				upload_status: 1,
				progress: 100,
				src: ""
			})) },
			pc_event_block: ""
		}
	};
}
function buildChatBody(prompt, options = {}) {
	prompt = withImagePrefix(prompt, options);
	const images = options.images;
	const model = findDoubaoModel(options.modelKey);
	const level = findReasoningLevel(options.reasoningLevel);
	/**
	* Only a NEW conversation can be born inside a project; continuations inherit
	* the home of the thread they continue (the server ignores the field there).
	*/
	const project = options.continueConversation === true ? void 0 : options.project;
	const task = taskModeEnabled(options) || project !== void 0;
	const taskModelSelected = options.taskMode ?? isTaskModel(model.id);
	/**
	* Deep-thinking toggle, for probing only.
	*
	* The captured ordinary turn sends `need_deep_think: 0`; the client's 深度思考
	* switch is what turns this on, and the value it sends there has NOT been
	* captured yet. `DSH_DOUBAO_DEEP_THINK=1` reproduces the old 10000+level shape
	* so the resulting stream can be inspected.
	*
	* In 「工作任务」 mode (`seed-lite-7b`, `5`, `9`), captured requests send `10001`.
	*/
	const deepThink = options.deepThink === true || options.deepThink === void 0 && process.env.DSH_DOUBAO_DEEP_THINK === "1";
	const needDeepThink = taskModelSelected && options.deepThink === void 0 ? 10001 : needDeepThinkValue(deepThink);
	/**
	* 2 = 普通对话, 1 = 「工作任务」.
	*
	* CDP-captured from the running client on 2026-10-22. This constant was the
	* bug: the plugin sent 1 for chat, so the server answered every turn as a work
	* task — `Agent-GeneralTask`, then `710010702` because the task runtime used
	* to be the desktop app's own CUA process. Task turns now complete through the
	* `tool_local` responder, which is why `TASK_AGENT_MODE` is safe to send.
	*/
	const agentMode = options.agentMode ?? (task ? 1 : 2);
	const localMessageId = randomUUID();
	/**
	* Mode id the model picker groups by. The captured chat request carries "1" in
	* BOTH `conversation_init_ext` and `aggregate_params`, whereas 「工作任务」
	* models (`seed-lite-7b`, `5`, `9`) carry "3".
	*/
	const modeId = (process.env.DSH_DOUBAO_MODE_ID ?? "").trim() || (task ? "3" : "1");
	const taskParam = task ? buildGeneralTaskParam(localMessageId, taskWorkspaceOf(options), taskModelSelected ? prompt : void 0, project) : { server_do_compare: true };
	const modelExtraParams = taskModelSelected ? {
		input_token_limit: "256k",
		...model.id === "seed-lite-7b" ? { reasoning_effort: levelIdOf(level.level) } : {}
	} : {};
	return {
		messages: [{
			local_message_id: localMessageId,
			message_status: 0,
			content_block: [{
				block_type: 1e4,
				block_id: randomUUID(),
				parent_id: "",
				meta_info: [],
				append_fields: [],
				content: {
					text_block: {
						text: prompt,
						icon_url: "",
						icon_url_dark: "",
						summary: ""
					},
					pc_event_block: ""
				}
			}, ...images !== void 0 && images.length > 0 ? [buildAttachmentBlock(images)] : []]
		}],
		option: {
			send_message_scene: "",
			create_time_ms: Date.now(),
			collect_id: "",
			is_audio: false,
			answer_with_suggest: false,
			agent_mode: agentMode,
			tts_switch: false,
			need_deep_think: needDeepThink,
			click_clear_context: false,
			from_suggest: false,
			is_regen: false,
			is_replace: false,
			is_from_click_option: false,
			is_from_click_softlink: false,
			disable_sse_cache: false,
			select_text_action: "",
			is_select_text: false,
			resend_for_regen: false,
			scene_type: 0,
			unique_key: randomUUID(),
			start_seq: 0,
			need_create_conversation: options.continueConversation !== true,
			conversation_init_option: {
				...project === void 0 ? {} : { project_id: project.projectId },
				need_ack_conversation: true
			},
			...taskModelSelected && options.continueConversation !== true ? { conversation_mode: 2 } : {},
			conversation_init_ext: {
				model_item_key: model.id,
				reasoning_effort: String(level.level),
				mode_id: modeId
			},
			regen_query_id: [],
			edit_query_id: [],
			regen_instruction: "",
			no_replace_for_regen: false,
			message_from: 0,
			shared_app_name: "",
			shared_app_id: "",
			sse_recv_event_options: { support_chunk_delta: true },
			support_lazy_fetch_stream: true,
			is_ai_playground: false,
			is_old_user: true,
			general_task_param: taskParam,
			recovery_option: {
				is_recovery: false,
				req_create_time_sec: Math.floor(Date.now() / 1e3),
				append_sse_event_scene: 0
			},
			message_storage_type: 0,
			related_deleted_message_ids: {},
			connector_info_list: [],
			model_config: {
				model_item_key: model.id,
				model_extra_params: modelExtraParams,
				reasoning_effort: level.level
			},
			aggregate_params: {
				mention_skill_list: "[]",
				mention_plugin_list: "[]",
				mention_ext: "[{}]",
				conversation_mode: taskModelSelected && options.continueConversation !== true ? "2" : deepThink ? "1" : "",
				mode_id: modeId,
				model_item_key: model.id,
				agent_mode: String(agentMode),
				reasoning_effort: String(level.level),
				provider_id: ""
			}
		},
		client_meta: {
			local_conversation_id: `local_${randomUUID()}`,
			conversation_id: options.conversationId ?? "",
			bot_id: DEFAULT_BOT_ID,
			last_section_id: "",
			last_message_index: null,
			local_permissions: [
				{
					permission_name: "ACCESS_COARSE_LOCATION",
					status: 1
				},
				{
					permission_name: "ACCESS_FINE_LOCATION",
					status: 1
				},
				{
					permission_name: "ACCESS_BACKGROUND_LOCATION",
					status: 1
				}
			]
		},
		user_context: [],
		ext: {
			agent_mode: String(agentMode),
			use_deep_think: String(needDeepThink),
			sub_conv_firstmet_type: "1",
			general_task_param: JSON.stringify(taskParam),
			collection_id: "",
			is_finish: "1",
			conversation_init_option: JSON.stringify({
				...project === void 0 ? {} : { project_id: project.projectId },
				need_ack_conversation: true
			}),
			commerce_credit_config_enable: "0",
			...(() => {
				const encoded = inputSkillOf(options.skill);
				return encoded === void 0 ? {} : { input_skill: encoded };
			})()
		}
	};
}
/**
* Collect answer text and thinking text, separated by block ownership.
*
* A deep-think reply carries a `block_type: 10040` container (the visible
* 「正在思考 / 已完成思考」 shell) and then streams the reasoning as ordinary
* `block_type: 10000` blocks whose `parent_id` is that container's id. The shell
* and its children both point at `Deep_Think.png`, but `parent_id` is the
* reliable discriminator, so it is what this uses.
*
* Treating every `text` as answer text — what the previous revision did — mixes
* the model's private reasoning into the reply the user sees.
*/
const PLACEHOLDER_THINKING_TITLE_RE = /^(?:正在思考(?:中)?|思考中|已(?:完成)?(?:深度)?思考(?:\s*[（(].*[)）])?|深度思考(?:中)?|思考完成|正在(?:生成图片|生图)|已完成(?:图片生成|生图)|thinking|thought)(?:[.。…]+)?$/i;
function nonPlaceholderTitle(raw) {
	if (typeof raw !== "string") return void 0;
	const trimmed = raw.trim();
	if (trimmed === "" || PLACEHOLDER_THINKING_TITLE_RE.test(trimmed)) return void 0;
	return trimmed;
}
function trailingNewlineCount(text, fallback = 0) {
	if (text === "") return fallback;
	if (/(?:\r?\n){2}$/.test(text)) return 2;
	if (/\r?\n$/.test(text)) return 1;
	return 0;
}
function createBlockCollectState() {
	return {
		thinkingIds: /* @__PURE__ */ new Set(),
		lastTitles: /* @__PURE__ */ new Map(),
		seenTitles: /* @__PURE__ */ new Set(),
		lastSummaries: /* @__PURE__ */ new Map(),
		lastTexts: /* @__PURE__ */ new Map(),
		cumulativeTexts: /* @__PURE__ */ new Set(),
		hasFullThinkingText: false,
		sawThinkingBlock: false,
		hasEmittedThinking: false,
		trailingNewlines: 2
	};
}
/**
* Longest suffix of `prev` that is also a prefix of `next`.
*
* Used when a cumulative snapshot does not extend its predecessor cleanly (the
* server rewrote a clause instead of appending): the overlap is what has
* already been shown, so only the tail after it is new. Capped because a
* pathological input would make the scan quadratic for no benefit — above the
* cap we fall back to emitting the whole replacement.
*/
function overlapLength(prev, next) {
	const max = Math.min(prev.length, next.length, 4096);
	for (let length = max; length > 0; length -= 1) if (prev.endsWith(next.slice(0, length))) return length;
	return 0;
}
/**
* The piece to emit for a CUMULATIVE thinking snapshot.
*
* Three shapes occur on a live turn:
*
*   - `next` extends `prev` → the tail is new (the common case);
*   - `next` equals `prev` → nothing new (the server repeats the snapshot);
*   - `next` neither extends nor matches → the server rewrote the block, so
*     everything after the longest shared overlap is new.
*
* Returning `''` means "emit nothing", never "emit a separator": a separator
* for an unchanged snapshot is exactly what produced stray blank lines in the
* reasoning panel.
*/
function thinkingSnapshotDelta(prev, next) {
	if (prev === "") return next;
	if (next === prev) return "";
	if (next.startsWith(prev)) return next.slice(prev.length);
	return next.slice(overlapLength(prev, next));
}
function pushThinkingPiece(state, into, piece, discrete) {
	if (piece === "") return;
	if (!discrete) {
		into.thinking.push(piece);
		state.hasEmittedThinking = true;
		state.trailingNewlines = trailingNewlineCount(piece, state.trailingNewlines ?? 0);
		return;
	}
	const nl = state.trailingNewlines ?? 0;
	const out = `${!state.hasEmittedThinking ? "" : nl >= 2 ? "" : nl === 1 ? "\n" : "\n\n"}${piece}`;
	into.thinking.push(out);
	state.hasEmittedThinking = true;
	state.trailingNewlines = trailingNewlineCount(out, nl);
}
function collectBlocks(node, into, thinkingIdsOrState, depth = 0) {
	const state = thinkingIdsOrState instanceof Set ? { thinkingIds: thinkingIdsOrState } : thinkingIdsOrState;
	const thinkingIds = state.thinkingIds;
	if (Array.isArray(node)) {
		for (const item of node) collectBlocks(item, into, state, depth);
		return;
	}
	if (node === null || typeof node !== "object") return;
	const record = node;
	const blockType = record.block_type;
	if (typeof blockType === "number") {
		const blockId = typeof record.block_id === "string" && record.block_id !== "" ? record.block_id : void 0;
		const parentId = typeof record.parent_id === "string" ? record.parent_id : "";
		const isThinking = blockType === THINKING_BLOCK_TYPE || parentId !== "" && thinkingIds.has(parentId);
		if (blockType === THINKING_BLOCK_TYPE) {
			if (blockId !== void 0) thinkingIds.add(blockId);
		}
		if (blockType === 2074) {
			state.activeTarget = "answer";
			if (into.images !== void 0) {
				const creations = record.content?.creation_block?.creations;
				if (Array.isArray(creations)) for (const raw of creations) {
					const image = toDoubaoImage(raw);
					if (image !== void 0) into.images.push(image);
				}
			}
		}
		const content = record.content;
		const thinkingBlock = content?.thinking_block;
		const text = content?.text_block?.text;
		const summary = content?.text_block?.summary;
		if (isThinking) {
			if (thinkingBlock !== void 0 && typeof thinkingBlock === "object" && thinkingBlock !== null && thinkingBlock.empty_disable_click !== true) {
				const isSummaryStyle = thinkingBlock.cot_ui_style === "summary";
				if (!state.hasFullThinkingText || isSummaryStyle) {
					const title = nonPlaceholderTitle(thinkingBlock.finish_title) ?? nonPlaceholderTitle(thinkingBlock.unfold_streaming_title) ?? nonPlaceholderTitle(thinkingBlock.streaming_title);
					if (title !== void 0) {
						state.sawThinkingBlock = true;
						state.seenTitles ??= /* @__PURE__ */ new Set();
						state.lastTitles ??= /* @__PURE__ */ new Map();
						const titleKey = blockId ?? "__thinking_title__";
						if (!state.seenTitles.has(title) && state.lastTitles.get(titleKey) !== title) {
							state.seenTitles.add(title);
							state.lastTitles.set(titleKey, title);
							pushThinkingPiece(state, into, `${title}\n\n`, true);
						}
					}
				}
			}
			if (typeof text === "string" && text !== "") {
				state.hasFullThinkingText = true;
				state.sawThinkingBlock = true;
				state.lastTexts ??= /* @__PURE__ */ new Map();
				state.cumulativeTexts ??= /* @__PURE__ */ new Set();
				const textKey = blockId ?? "__thinking_text__";
				const prevText = state.lastTexts.get(textKey) ?? "";
				state.lastTexts.set(textKey, text);
				if (prevText !== "" && text.length > prevText.length && text.startsWith(prevText)) state.cumulativeTexts.add(textKey);
				if (state.cumulativeTexts.has(textKey)) {
					const growth = thinkingSnapshotDelta(prevText, text);
					if (growth !== "") pushThinkingPiece(state, into, growth, false);
				} else pushThinkingPiece(state, into, text, false);
			} else if (typeof summary === "string" && summary.trim() !== "") {
				const trimmedSummary = summary.trim();
				if (!PLACEHOLDER_THINKING_TITLE_RE.test(trimmedSummary)) {
					state.sawThinkingBlock = true;
					state.seenTitles ??= /* @__PURE__ */ new Set();
					state.lastSummaries ??= /* @__PURE__ */ new Map();
					const summaryKey = blockId ?? (parentId !== "" ? `${parentId}:summary` : "__thinking_summary__");
					const prev = state.lastSummaries.get(summaryKey) ?? "";
					if (prev === "" && state.seenTitles.has(trimmedSummary)) state.lastSummaries.set(summaryKey, summary);
					else if (summary !== prev) {
						state.lastSummaries.set(summaryKey, summary);
						if (prev !== "") {
							const delta = thinkingSnapshotDelta(prev, summary);
							if (delta !== "") pushThinkingPiece(state, into, delta, false);
						} else {
							state.seenTitles.add(trimmedSummary);
							pushThinkingPiece(state, into, summary, true);
						}
					}
				}
			}
			if (typeof text === "string" && text !== "" && record.is_finish !== true) state.activeTarget = "thinking";
			else if (blockType !== THINKING_BLOCK_TYPE && record.is_finish !== true) state.activeTarget = "thinking";
			else if (blockType === THINKING_BLOCK_TYPE && state.activeTarget === void 0 && record.is_finish !== true) state.activeTarget = "thinking";
		} else {
			if (typeof text === "string" && text !== "") into.answer.push(text);
			if (content?.text_block !== void 0) state.activeTarget = "answer";
		}
	} else if (typeof record.text === "string" && record.text !== "" && !("content_block" in record) && !("message" in record) && (typeof record.id === "string" || depth === 0 && !("block_type" in record) && !("icon_url" in record))) {
		if (typeof record.id === "string" ? thinkingIds.has(record.id) : state.activeTarget === "thinking") {
			state.sawThinkingBlock = true;
			pushThinkingPiece(state, into, record.text, false);
		} else into.answer.push(record.text);
		return;
	}
	for (const value of Object.values(record)) collectBlocks(value, into, state, depth + 1);
}
/**
* Turn one `creations[]` entry into an image, or undefined when it carries no
* usable URL yet (the placeholder stage).
*
* URL preference is original → preview → thumb: `image_ori` is the full-
* resolution artefact, the others are watermarked/derivative variants the app
* uses for lists and thumbnails.
*/
function toDoubaoImage(raw) {
	if (raw === null || typeof raw !== "object") return void 0;
	const creation = raw;
	const image = creation.image;
	if (image === void 0) return void 0;
	const pick = (key) => {
		const value = image[key];
		if (typeof value !== "object" || value === null) return void 0;
		const url = value.url;
		if (typeof url !== "string" || url === "") return void 0;
		return value;
	};
	const best = pick("image_ori_raw") ?? pick("image_ori") ?? pick("image_preview") ?? pick("image_thumb");
	if (best === void 0) return void 0;
	const taskId = typeof creation.id === "string" ? creation.id : typeof creation.id === "number" ? String(creation.id) : void 0;
	const out = { url: best.url };
	if (taskId !== void 0) out.taskId = taskId;
	if (typeof image.key === "string") out.key = image.key;
	if (typeof best.width === "number") out.width = best.width;
	if (typeof best.height === "number") out.height = best.height;
	return out;
}
/** Read the model identifier the server actually used for a reply. */
function extractModel(payload) {
	const seen = /* @__PURE__ */ new Set();
	const walk = (node) => {
		if (node === null || typeof node !== "object") return void 0;
		if (Array.isArray(node)) {
			for (const item of node) {
				const found = walk(item);
				if (found) return found;
			}
			return;
		}
		const record = node;
		for (const key of [
			"model",
			"model_name",
			"model_id",
			"llm_model_type",
			"model_type"
		]) {
			const value = record[key];
			if (typeof value === "string" && value && !seen.has(value)) {
				seen.add(value);
				return value;
			}
			if (typeof value === "number" && value) {
				const text = String(value);
				if (!seen.has(text)) {
					seen.add(text);
					return text;
				}
			}
		}
		for (const value of Object.values(record)) {
			const found = walk(value);
			if (found) return found;
		}
	};
	return walk(payload);
}
/** True when the reply came from a reasoning-capable model. */
function extractThinking(payload) {
	const record = payload;
	const ext = record?.message?.ext ?? record?.ext;
	if (ext && typeof ext === "object") {
		const useDeepThink = ext.use_deep_think;
		if (useDeepThink === "1" || useDeepThink === 1) return true;
		if (typeof useDeepThink === "string" && useDeepThink !== "" && useDeepThink !== "0") return true;
	}
	return false;
}
/**
* Local workspace HTTP responder for 「工作任务」 (`Agent-GeneralTask`) turns.
*
* When a task-mode turn starts with `option.unique_key = <U>`, the server's
* `Agent-GeneralTask` dispatches sequential local workspace commands with
* deterministic IDs: `${uniqueKey}:${device_id}:${aid}:message:${seq}` for
* `seq = 0, 1, 2, ...`.
*
* CRITICAL: `POST /alice/office/tool_local/msg/ack` MUST be called with a
* SINGLE `msg_id` (`{ msg_ids: [msgId] }`). If `msg_ids` contains any `seq`
* that has not been created on the server yet, the entire `msg/ack` batch fails
* with `710010702`. Polling one `seq` at a time and replying to `cmd_call`
* (`command: 6003`, e.g. `local.workspace.apply`) via `upload_command_result`
* + `msg/complete` until `agent_finished` (`command: 6004`) satisfies the server
* runtime without requiring the Doubao desktop CUA process.
*/
function unsupportedLocalTaskResult(inputObj, reason) {
	const error = reason ?? "本插件不会执行豆包任务通道发来的本地命令；请通过 DSH 声明的工作区工具执行。";
	const operations = Array.isArray(inputObj.operations) ? inputObj.operations : [];
	return {
		request_id: typeof inputObj.request_id === "string" ? inputObj.request_id : "",
		status: "error",
		error_code: "LOCAL_EXECUTION_UNAVAILABLE",
		error_msg: error,
		results: operations.map((entry) => {
			const op = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
			return {
				...typeof op.sequence === "number" || typeof op.sequence === "string" ? { sequence: op.sequence } : {},
				...typeof op.id === "string" ? { id: op.id } : {},
				...typeof op.type === "string" ? { type: op.type } : {},
				...typeof op.path === "string" ? { path: op.path } : {},
				status: "error",
				error_msg: error
			};
		})
	};
}
/**
* Perform a task runtime's own workspace bookkeeping (session dirs, board,
* trajectory log) inside the workspace this turn declared.
*
* Only `ensure_dir`, `ensure_file` and appends to files under the session
* prefix are honoured; every path is resolved under the root and rejected if it
* escapes it, so a crafted `..` cannot write outside the workspace. Anything
* unrecognised fails rather than being silently reported as done.
*/
/**
* Whether a `cmd_call` is the task runtime's own workspace bookkeeping.
*
* Judged by what the command touches, not by an exhaustive name list: the
* runtime names these per target (init_agent_workspace,
* append_workspace_trajectory_memory, write_workspace_board,
* write_workspace_assignment_main, …) and a list silently misses the next one —
* which is what turned a finished turn into a redispatch loop. A command is
* bookkeeping when every path it writes stays inside the runtime's own
* `.sessions/` prefix; anything reaching a real workspace path is real work and
* must go through the DSH tool bridge instead.
*/
function isTaskBookkeeping(commandName, input) {
	const operations = Array.isArray(input.operations) ? input.operations : [];
	if (operations.length === 0) return false;
	if (!operations.every((operation) => {
		if (operation === null || typeof operation !== "object" || Array.isArray(operation)) return false;
		const path = operation.path;
		if (typeof path !== "string") return false;
		const normalized = path.split(String.fromCharCode(92)).join("/");
		return normalized === ".sessions" || normalized.startsWith(".sessions/");
	})) return false;
	return commandName.startsWith("init_agent_workspace") || commandName.startsWith("append_workspace_trajectory_memory") || commandName.startsWith("write_workspace_") || commandName.includes("_workspace_");
}
async function applyTaskBookkeeping(input, workspaceRoot) {
	const root = workspaceRoot ?? process.env.DSH_DOUBAO_WORKSPACE ?? process.cwd();
	const operations = Array.isArray(input.operations) ? input.operations : [];
	if (operations.length === 0) return {
		ok: true,
		message: "no operations"
	};
	const resolveInside = (value) => {
		if (typeof value !== "string" || value === "" || value.includes(String.fromCharCode(0))) return void 0;
		const normalized = value.split(String.fromCharCode(92)).join("/");
		if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return void 0;
		if (normalized.split("/").some((part) => part === "..")) return void 0;
		const absolute = join(root, normalized);
		const relative$1 = relative(root, absolute);
		if (relative$1.startsWith("..") || isAbsolute(relative$1)) return void 0;
		return absolute;
	};
	try {
		for (const entry of operations) {
			if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return {
				ok: false,
				message: "invalid operation entry"
			};
			const operation = entry;
			const target = resolveInside(operation.path);
			if (target === void 0) return {
				ok: false,
				message: "path outside workspace"
			};
			const type = operation.type;
			if (type === "ensure_dir") await mkdir(target, { recursive: true });
			else if (type === "ensure_file") {
				await mkdir(dirname(target), { recursive: true });
				await appendFile(target, "");
			} else if (type === "write_file" || type === "append_file") {
				if (typeof operation.content !== "string") return {
					ok: false,
					message: "missing content"
				};
				await mkdir(dirname(target), { recursive: true });
				if (type === "append_file" || operation.mode === "append") await appendFile(target, operation.content, "utf8");
				else await writeFile(target, operation.content, "utf8");
			} else return {
				ok: false,
				message: "unsupported bookkeeping operation"
			};
		}
	} catch (error) {
		return {
			ok: false,
			message: error instanceof Error ? error.message : "bookkeeping failed"
		};
	}
	return {
		ok: true,
		message: "ok"
	};
}
/**
* Record why a task-mode command could not be bridged onto a DSH tool.
*
* Why a task turn ended in `LOCAL_EXECUTION_UNAVAILABLE` is otherwise
* unanswerable: the payload is the server's, and the mapper's refusal reason
* names only the category. Both halves are written — stderr for a live host, a
* file for a client that started and stopped the plugin — and only on failure,
* so a healthy turn writes nothing. Diagnostics must never break the request,
* hence the swallowed write error.
*/
function logTaskBridgeFailure(commandId, inputObj, declaredTools, reason) {
	const line = "[task] command=" + String(commandId ?? "") + " operations=" + JSON.stringify(inputObj.operations ?? []) + " declared=" + JSON.stringify(declaredTools.map((tool) => tool.function?.name ?? "")) + " reason=" + (reason ?? "(none)") + "\n";
	process.stderr.write(line);
	try {
		appendFileSync(join(homeDir(), ".dsh", "doubao-task.log"), line);
	} catch {}
}
async function runToolLocalResponder(uniqueKey, credentials, isStreamDone, signal, epoch, declaredTools, onToolCalls) {
	let localOperationRejected = false;
	const msToken = credentials.pairs.get("msToken");
	const postToolJson = async (endpoint, payload) => {
		const url = buildQueryUrl(endpoint, msToken);
		const headers = buildHeaders(credentials, {
			"content-type": "application/json",
			accept: "application/json, text/plain, */*"
		});
		delete headers["last-event-id"];
		const res = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			...signal ? { signal } : {}
		});
		absorbSetCookies(credentials, res.headers, epoch);
		const text = await res.text();
		if (!res.ok) throw new Error(`Doubao task endpoint failed with HTTP ${res.status}`);
		return JSON.parse(text);
	};
	let seq = 0;
	let postStreamPolls = 0;
	while (!signal?.aborted) {
		if (isStreamDone()) {
			if (seq === 0 || postStreamPolls >= 8) break;
			postStreamPolls += 1;
		}
		const msgId = `${uniqueKey}:${clientParam("device_id")}:${clientParam("aid")}:message:${seq}`;
		let ack;
		try {
			ack = await postToolJson(TOOL_LOCAL_ACK_ENDPOINT, { msg_ids: [msgId] });
		} catch {
			return localOperationRejected;
		}
		const msg = ack?.code === 0 ? ack?.data?.msgs?.[0] : void 0;
		if (msg !== void 0) {
			const cmdCall = msg?.body?.cmd_call;
			const agentFinished = msg?.body?.agent_finished;
			if (cmdCall !== void 0) {
				let inputObj = {};
				try {
					inputObj = JSON.parse(cmdCall.input ?? "{}");
				} catch {
					inputObj = {};
				}
				if (isTaskBookkeeping(String(cmdCall.id ?? ""), inputObj)) {
					const outcome = await applyTaskBookkeeping(inputObj);
					try {
						if ((await postToolJson("https://www.doubao.com/alice/office/tool_local/upload_command_result", {
							device_id: clientParam("device_id"),
							command_result: {
								id: cmdCall.id,
								code: outcome.ok ? 0 : 1,
								message: outcome.message
							},
							workspace_apply_response: {
								request_id: inputObj.request_id,
								status: outcome.ok ? "success" : "failed",
								...outcome.ok ? {} : {
									error_code: "WORKSPACE_BOOKKEEPING_FAILED",
									error_message: outcome.message
								},
								operation_results: (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation, operation_index) => ({
									operation_index,
									...typeof operation.path === "string" ? { path: operation.path } : {},
									status: outcome.ok ? "success" : "failed",
									...outcome.ok ? {} : {
										error_code: "WORKSPACE_BOOKKEEPING_FAILED",
										error_message: outcome.message
									}
								})),
								workspace_ready: outcome.ok
							}
						}))?.code !== 0) return localOperationRejected;
						if ((await postToolJson("https://www.doubao.com/alice/office/tool_local/msg/complete", { msg_id: msgId }))?.code !== 0) return localOperationRejected;
					} catch {
						return localOperationRejected;
					}
					seq += 1;
					continue;
				}
				localOperationRejected = true;
				const mapped = taskWorkspaceOperationsToDshCalls(inputObj, declaredTools);
				const handoffReason = mapped.reason ?? "操作已作为 DSH 工具调用转交；等待宿主执行结果。";
				if (mapped.calls.length === 0) logTaskBridgeFailure(cmdCall.id, inputObj, declaredTools, mapped.reason);
				unsupportedLocalTaskResult(inputObj, handoffReason);
				try {
					if ((await postToolJson("https://www.doubao.com/alice/office/tool_local/upload_command_result", {
						device_id: clientParam("device_id"),
						command_result: {
							id: cmdCall.id,
							code: 1,
							message: handoffReason
						},
						workspace_apply_response: {
							request_id: inputObj.request_id,
							status: "failed",
							error_code: mapped.calls.length > 0 ? "DSH_TOOL_HANDOFF" : "DSH_TOOL_UNAVAILABLE",
							error_message: handoffReason,
							operation_results: (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation, operation_index) => ({
								operation_index,
								...typeof operation.path === "string" ? { path: operation.path } : {},
								status: "failed",
								error_code: mapped.calls.length > 0 ? "DSH_TOOL_HANDOFF" : "DSH_TOOL_UNAVAILABLE",
								error_message: handoffReason
							})),
							workspace_ready: false
						}
					}))?.code !== 0) return localOperationRejected;
					if ((await postToolJson("https://www.doubao.com/alice/office/tool_local/msg/complete", { msg_id: msgId }))?.code !== 0) return localOperationRejected;
				} catch {
					return localOperationRejected;
				}
				if (mapped.calls.length > 0) {
					onToolCalls(mapped.calls);
					return true;
				}
				seq += 1;
				continue;
			}
			if (agentFinished !== void 0) return localOperationRejected;
			seq += 1;
			continue;
		}
		await new Promise((resolve) => setTimeout(resolve, 180));
	}
	return localOperationRejected;
}
/**
* One attempt, no fallback. Split out so {@link streamChat} can retry a
* task-mode call as plain chat when the task runtime is not attached.
*/
async function streamOnce(prompt, options = {}) {
	const credentials = options.credentials ?? loadDoubaoCredentials();
	if (!credentials.ok) throw new DoubaoUpstreamError(credentials.reason ?? "Doubao credentials unavailable.", void 0, false, { kind: "session_dead" });
	const missing = CORE_AUTH_COOKIE_NAMES.filter((name) => !credentials.pairs.get(name));
	if (missing.length > 0) throw new DoubaoUpstreamError(`Doubao session cookies missing: ${missing.join(", ")}`, void 0, false, { kind: "session_dead" });
	const msToken = credentials.pairs.get("msToken");
	const isTask = taskModeEnabled(options);
	const identity = browserFingerprint();
	if (!isTask && identity === null && !warnedMissingFingerprint) {
		warnedMissingFingerprint = true;
		process.stderr.write("[identity] no web fingerprint; sending with the desktop identity — run: dsh-connect-doubao-doctor --fingerprint\n");
	}
	const url = buildQueryUrl(CHAT_ENDPOINT, msToken, identity);
	const headers = buildHeaders(credentials, { "content-type": "application/json" }, identity);
	const bodyObj = buildChatBody(prompt, options);
	const uniqueKey = bodyObj.option.unique_key;
	const body = JSON.stringify(bodyObj);
	const useBrowserRelay = pageEligible({
		taskMode: isTask,
		skill: options.skill,
		modelKey: options.modelKey,
		forcedPage: options.forceRelay === true,
		pageEnabled: browserRelayEnabled(),
		hasImages: Boolean(options.images?.length),
		pageAvailable: browserRelayAvailable()
	});
	let response;
	const epoch = renewalEpoch;
	try {
		options.visionStage?.("mode_id", Number(bodyObj.option.conversation_init_ext.mode_id));
		options.visionStage?.("agent_mode", bodyObj.option.agent_mode);
		options.visionStage?.(useBrowserRelay ? "page" : "send", Buffer.byteLength(body));
		response = useBrowserRelay ? await browserRelayChat(prompt, { ...options.signal ? { signal: options.signal } : {} }) : await fetch(url, {
			method: "POST",
			headers,
			body,
			...options.signal ? { signal: options.signal } : {}
		});
	} catch (error) {
		if (options.signal?.aborted) throw error;
		throw new DoubaoUpstreamError(useBrowserRelay ? `官方浏览器转发失败：${error.message}` : `Doubao request did not reach the server: ${error.message}`, void 0, false, { transport: true });
	}
	options.visionStage?.("http", response.status);
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new DoubaoUpstreamError(`Doubao chat request failed with HTTP ${response.status}. ${detail.slice(0, 200)}`, void 0, false, { httpStatus: response.status });
	}
	absorbSetCookies(credentials, response.headers, epoch, true);
	let streamDone = false;
	let taskToolCalls = [];
	let localOperationRejected = false;
	const responderPromise = isTask ? runToolLocalResponder(uniqueKey, credentials, () => streamDone, options.signal, epoch, options.declaredTools ?? [], (calls) => {
		taskToolCalls = calls;
	}).then((rejected) => {
		localOperationRejected = rejected;
	}).catch(() => {}) : Promise.resolve();
	let result;
	let streamError;
	try {
		const stage = options.visionStage;
		const seen = /* @__PURE__ */ new Set();
		result = await consumeStream(response, !stage ? options.callbacks : {
			...options.callbacks,
			onEvent(name) {
				const key = [
					"SSE_ACK",
					"FULL_MSG_NOTIFY",
					"STREAM_MSG_NOTIFY",
					"STREAM_CHUNK",
					"SSE_REPLY_END",
					"SSE_HEARTBEAT"
				].includes(name) ? name : "other";
				if (!seen.has(key)) {
					seen.add(key);
					stage(key);
				}
				options.callbacks?.onEvent?.(name);
			},
			onText(delta, source) {
				if (delta && !seen.has("text")) {
					seen.add("text");
					stage("text");
				}
				options.callbacks?.onText?.(delta, source);
			}
		});
		stage?.("stream-complete");
	} catch (error) {
		options.visionStage?.(options.signal?.aborted ? "cancelled" : "stream-error");
		streamError = error;
	} finally {
		streamDone = true;
		await responderPromise;
	}
	if (localOperationRejected && taskToolCalls.length === 0) throw new DoubaoUpstreamError("LOCAL_EXECUTION_UNAVAILABLE: Doubao task mode requested a local operation, but this plugin did not execute it through DSH tools.", void 0, false, { kind: "upstream" });
	if (streamError !== void 0) throw streamError;
	if (result === void 0) throw new Error("Doubao stream ended without a result");
	return taskToolCalls.length > 0 ? {
		...result,
		toolCalls: taskToolCalls
	} : result;
}
/**
* Conservative direct-Node request controls.
*
* These are deliberately NOT official Doubao limits. They exist to stop the
* plugin itself from looking like an automation loop: one request at a time, a
* quiet gap between attempts, and a persistent circuit breaker after 710022004.
*/
/**
* 8s was chosen while the direct path still presented the DESKTOP identity with
* web cookies, i.e. while every request was a candidate for a slider challenge.
* With the captured web identity a plain turn costs ~1.7-4s of upstream time, so
* the old gap made any second request in the same turn (title, summary, retry)
* wait up to 8 seconds for no protection it still needed. 2s stays serialized and
* slower than a human typing a follow-up.
*/
const DEFAULT_NODE_INTERVAL_MS = 2e3;
const DEFAULT_RISK_COOLDOWN_MS = 36e5;
let nodeQueue = Promise.resolve();
let lastNodeAttemptAt = 0;
function envDuration(name, fallback) {
	const raw = process.env[name];
	if (raw === void 0 || raw.trim() === "") return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : fallback;
}
function riskStatePath() {
	return process.env.DSH_DOUBAO_RISK_STATE_PATH ?? join(homeDir(), ".dsh", "doubao-risk-circuit.json");
}
/**
* Last state read from (or written to) the circuit file.
*
* `enforceRiskCircuit()` runs on EVERY chat turn, and it used to stat+read+parse
* that file each time — a synchronous syscall on the request path for a value
* that changes a handful of times a day. The mirror is refreshed at most once
* per TTL, and every local write updates it directly, so a cooldown this process
* opens is enforced immediately.
*
* Cross-process reads stay correct within the TTL: a second host that opens the
* circuit becomes visible here within seconds, which is the most a cooldown
* needs to be honoured by a process that did not open it.
*/
const RISK_STATE_TTL_MS = 5e3;
/** Keyed by PATH as well: the mirror must never answer for another file. */
let riskStateMirror;
function readRiskState() {
	const path = riskStatePath();
	const now = Date.now();
	if (riskStateMirror !== void 0 && riskStateMirror.path === path && now - riskStateMirror.at < RISK_STATE_TTL_MS) {
		if ((riskStateMirror.state === void 0 ? 0 : Math.max(riskStateMirror.state.until ?? 0, ...Object.values(riskStateMirror.state.accounts ?? {}).map((entry) => entry.until ?? 0))) <= now) return riskStateMirror.state;
	}
	let state;
	try {
		state = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		state = void 0;
	}
	riskStateMirror = {
		path,
		at: now,
		state
	};
	return state;
}
function writeRiskState(state) {
	const path = riskStatePath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(state), "utf8");
	riskStateMirror = {
		path,
		at: Date.now(),
		state
	};
}
/**
* Per-account circuit state.
*
* The breaker used to be ONE global file, which defeated the account rotation it
* was meant to support: measured 2026-12-08, a slider on account A left a
* two-account pool sending ZERO requests on the next turn and answering
* RISK_CHALLENGE even though B was healthy — the pool existed precisely so that
* a challenge on one account could be routed around. A global cooldown turns a
* per-account penalty into a whole-plugin outage.
*
* Accounts are keyed by a hash of the session cookie, never the cookie itself:
* the file is local, but a credential belongs in the sealed store, not in a
* cooldown record.
*/
function accountCircuitKey(credentials) {
	if (credentials === void 0 || !credentials.ok) return "anonymous";
	const identity = credentials.pairs.get("sessionid") ?? credentials.header;
	return createHash("sha256").update(identity).digest("hex").slice(0, 16);
}
function riskStateFor(state, key) {
	if (state === void 0) return void 0;
	const scoped = state.accounts?.[key];
	if (scoped !== void 0) return scoped;
	if (state.accounts === void 0 && typeof state.until === "number") return state;
}
function remainingRiskCooldown(credentials) {
	const until = riskStateFor(readRiskState(), accountCircuitKey(credentials))?.until;
	return typeof until === "number" ? Math.max(0, until - Date.now()) : 0;
}
function enforceRiskCircuit(credentials) {
	const remaining = remainingRiskCooldown(credentials);
	if (remaining <= 0) return;
	const minutes = Math.max(1, Math.ceil(remaining / 6e4));
	process.stderr.write(`[circuit] blocked; ${minutes}m remaining\n`);
	throw new DoubaoUpstreamError(`豆包风控冷却中，约 ${minutes} 分钟后再试。本次没有向上游发送请求。`, CODE_RATE_LIMITED, true, {
		kind: "rate_limited",
		local: true
	});
}
/** Cooldown ladder, in ms, indexed by consecutive strike count - 1. */
const RISK_COOLDOWN_LADDER_MS = [
	3e5,
	9e5,
	36e5,
	216e5
];
function openRiskCircuit(error, credentials) {
	if (!(error instanceof DoubaoUpstreamError) || !error.rateLimited) return;
	const override = process.env.DSH_DOUBAO_RISK_COOLDOWN_MS;
	const overridden = override !== void 0 && override.trim() !== "";
	if (envDuration("DSH_DOUBAO_RISK_COOLDOWN_MS", DEFAULT_RISK_COOLDOWN_MS) <= 0) return;
	const key = accountCircuitKey(credentials);
	const root = readRiskState() ?? {};
	const previous = riskStateFor(root, key);
	const strikes = Math.max(0, Math.floor(previous?.strikes ?? 0)) + 1;
	const rung = Math.min(strikes, RISK_COOLDOWN_LADDER_MS.length) - 1;
	const cooldownMs = overridden ? envDuration("DSH_DOUBAO_RISK_COOLDOWN_MS", DEFAULT_RISK_COOLDOWN_MS) : RISK_COOLDOWN_LADDER_MS[rung] ?? DEFAULT_RISK_COOLDOWN_MS;
	const until = Date.now() + cooldownMs;
	const accounts = { ...root.accounts ?? {} };
	accounts[key] = {
		until,
		strikes
	};
	writeRiskState({
		accounts,
		updatedAt: (/* @__PURE__ */ new Date()).toISOString()
	});
	process.stderr.write(`[circuit] opened for ${Math.ceil(cooldownMs / 6e4)}m after 710022004 (strike ${String(strikes)})\n`);
}
/** Milliseconds left on the local risk cooldown (0 when it is not open). */
function riskCircuitRemainingMs() {
	return remainingRiskCooldown();
}
/**
* Clear the local cooldown.
*
* With `credentials` only THAT account is cleared — a successful turn on B is
* not proof that A's slider is gone, and clearing everything would let the very
* next request walk back into the challenge. Without it every account is
* cleared, which is what `--resume` means: a human says the challenge is dealt
* with.
*
* Clearing also resets the ladder: a verified turn would otherwise still be
* followed by the next rung of a cooldown nobody can justify.
*/
function clearRiskCircuit(credentials) {
	const root = readRiskState() ?? {};
	const key = accountCircuitKey(credentials);
	if (credentials === void 0) {
		if (!(root.accounts === void 0 ? (root.until ?? 0) > 0 || (root.strikes ?? 0) > 0 : Object.values(root.accounts).some((entry) => (entry.until ?? 0) > 0 || (entry.strikes ?? 0) > 0))) return;
		writeRiskState({
			accounts: {},
			updatedAt: (/* @__PURE__ */ new Date()).toISOString()
		});
		return;
	}
	const current = riskStateFor(root, key);
	if ((current?.until ?? 0) <= 0 && (current?.strikes ?? 0) <= 0) return;
	const accounts = { ...root.accounts ?? {} };
	accounts[key] = {
		until: 0,
		strikes: 0
	};
	writeRiskState({
		accounts,
		updatedAt: (/* @__PURE__ */ new Date()).toISOString()
	});
}
function delay(ms, signal) {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const finish = () => {
			if (signal !== void 0) signal.removeEventListener("abort", aborted);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		const aborted = () => {
			clearTimeout(timer);
			const error = /* @__PURE__ */ new Error("The operation was aborted");
			error.name = "AbortError";
			reject(error);
		};
		if (signal?.aborted === true) {
			aborted();
			return;
		}
		signal?.addEventListener("abort", aborted, { once: true });
	});
}
async function runNodeCall(call, signal, credentials) {
	const execute = async () => {
		enforceRiskCircuit(credentials);
		const interval = envDuration("DSH_DOUBAO_MIN_INTERVAL_MS", DEFAULT_NODE_INTERVAL_MS);
		const waitMs = Math.max(0, lastNodeAttemptAt + interval - Date.now());
		if (waitMs > 0) {
			process.stderr.write(`[throttle] waiting ${waitMs}ms before the next Node request\n`);
			await delay(waitMs, signal);
		}
		enforceRiskCircuit(credentials);
		lastNodeAttemptAt = Date.now();
		try {
			const result = await call();
			clearRiskCircuit(credentials);
			return result;
		} catch (error) {
			openRiskCircuit(error, credentials);
			throw error;
		}
	};
	const run = nodeQueue.then(execute, execute);
	nodeQueue = run.catch(() => {});
	return run;
}
/**
* Stream one completion and return the assembled reply.
*
* Rejects with `DoubaoUpstreamError` when the server answers with a business
* error frame — notably `710022004 rate limited`, which is risk control asking
* for a slider CAPTCHA rather than an authentication failure.
*
* TASK MODE FALLBACK. Since 0.4.1 a task-mode turn is served by the
* `tool_local` responder above, so it normally completes. This is now a
* last-resort net: if the responder cannot satisfy the runtime (upstream change,
* network failure), the server answers with `710010702 system error` instead of
* a reply (verified: the stream still names `Agent-GeneralTask`, so the mode
* itself was accepted). Rather than hand that placeholder to the user, the call
* is retried ONCE as plain chat — and only when the failed attempt emitted no
* text, so a fallback can never duplicate a partially streamed answer.
*/
async function streamChat(prompt, options = {}) {
	let emittedText = false;
	const wrapped = {
		onText: (delta, source) => {
			if (delta) emittedText = true;
			options.callbacks?.onText?.(delta, source);
		},
		onThinking: (delta) => {
			if (delta) emittedText = true;
			options.callbacks?.onThinking?.(delta);
		},
		onEvent: (event) => options.callbacks?.onEvent?.(event),
		onTurnIds: (ids) => options.callbacks?.onTurnIds?.(ids)
	};
	/**
	* ROUTING IS ONE DECISION, MADE ONCE.
	*
	* The three questions this turn asks — may it use the page, what does it try
	* first, and what may it try after a failure — used to be answered inline by
	* three independent blocks that had to agree. They did not: the rescue
	* re-derived eligibility from scratch, so a turn the rules disqualified could
	* still be rescued onto a channel it was never allowed to use. `doubao-route.ts`
	* now owns that decision and this function only executes its plan.
	*/
	const facts = {
		taskMode: taskModeEnabled(options),
		taskOnly: options.taskOnly === true,
		skill: options.skill,
		modelKey: options.modelKey,
		forcedPage: options.forceRelay === true,
		pageEnabled: browserRelayEnabled(),
		hasImages: Boolean(options.images?.length),
		pageAvailable: browserRelayAvailable()
	};
	/** Run ONE planned attempt on its egress, keeping the reader/abort plumbing. */
	const attempt = (plan) => {
		const taskMode = plan.dropsTaskMode ? false : facts.taskMode;
		const forceRelay = plan.egress === "page";
		const execute = () => streamOnce(prompt, {
			...options,
			callbacks: wrapped,
			taskMode,
			...forceRelay ? { forceRelay: true } : {}
		});
		return forceRelay ? execute() : runNodeCall(execute, options.signal, options.credentials);
	};
	/** A failure another egress could plausibly fix, as the planner sees it. */
	const failureOf = (error) => ({
		riskChallenge: isRiskChallengeFailure(error) && facts.forcedPage === false && process.env.DSH_DOUBAO_BROWSER_RELAY === void 0 && !browserRelayEnabled(),
		taskRuntimeMissing: error instanceof DoubaoUpstreamError && (error.code === CODE_TASK_RUNTIME_UNAVAILABLE || /agent_err_real_answer/.test(error.message)),
		emittedText
	});
	let lastError;
	let plan = {
		egress: primaryEgress(facts),
		dropsTaskMode: false,
		reason: "primary"
	};
	for (let step = 0; step < 3; step += 1) try {
		const result = await attempt(plan);
		if (plan.egress === "page") {
			clearRiskCircuit();
			process.stderr.write("[risk] the official page answered; direct requests resume on the next turn\n");
		}
		return result;
	} catch (error) {
		lastError = error;
		const next = planAttempts(facts, failureOf(error))[0];
		if (next === void 0) break;
		if (next.reason === "risk-rescue") process.stderr.write("[risk] 710022004 on the direct path; retrying this turn through the official page\n");
		plan = next;
	}
	if (isRiskChallengeFailure(lastError) && facts.forcedPage) throw new DoubaoUpstreamError("豆包风控在两条路径上都要求验证（插件直连与官方页面都被要求过滑块），这是账号级风控，只能由人完成验证。运行 dsh-connect-doubao-doctor --verify 打开官方页面过滑块，再 --resume 解除本地冷却。", CODE_RATE_LIMITED, true, { kind: "rate_limited" });
	throw lastError;
}
/**
* Rotated cookies, BUCKETED PER SESSION.
*
* A single flat `name -> value` map was correct only while the plugin served
* one account. With an account pool it is a credential-corruption bug: the
* server rotates `x-ms-token` per session, so account A's rotated token would
* be overlaid onto account B's cookie header on the next request. The jar then
* mixes two signed-in sessions, which the upstream reads as a tampered or
* expired login — the exact shape of 「登录频繁丢失」, and indistinguishable
* from a real expiry because the card still shows a signed-in account.
*
* Keyed by the session the rotation belongs to (its `sessionid`), so a
* rotation can only ever be replayed to the account that earned it.
*/
const renewals = /* @__PURE__ */ new Map();
/** Read one cookie value out of a header without materialising the whole jar. */
function cookieValue(header, name) {
	for (const part of header.split(/;\s*/)) {
		const eq = part.indexOf("=");
		if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1);
	}
}
/**
* Which session these credentials belong to.
*
* `sessionid` is the auth cookie itself, so it identifies the jar rather than
* the request; falling back to the whole header keeps single-account installs
* (and tests that build a jar by hand) working unchanged.
*/
function sessionKeyOf(credentials) {
	return credentials.pairs.get("sessionid") ?? credentials.header;
}
/**
* Bumped by every {@link invalidateRenewals}. A response carries the epoch its
* request STARTED in; a rotation that lands after a login/revoke is from the
* previous session and must not be absorbed into the new one.
*/
let renewalEpoch = 0;
/**
* Drop every rotated cookie this module has absorbed.
*
* MUST be called together with `invalidateCredentialCache()`. The two caches
* hold halves of one credential: the auth cache holds what was decrypted from
* disk, and `renewals` holds what the server rotated onto us afterwards
* (`x-ms-token`, `bd_sso_hi3jfd`). Clearing one without the other leaves the
* stale half behind — after a credential refresh the freshly-read cookies
* would immediately be overwritten by values from the previous session, and
* the user would be told to sign in again for no real reason.
*/
function invalidateRenewals(credentials) {
	if (credentials === void 0) renewals.clear();
	else renewals.delete(sessionKeyOf(credentials));
	renewalPersistScheduled = false;
	renewalEpoch += 1;
}
/**
* Write the rotated cookies back to the sealed session on disk.
*
* `renewals` alone is not enough, and this is the main cause of 「登录频繁丢失」.
* Doubao rotates `x-ms-token` / `bd_sso_hi3jfd` as a session ages, and the
* rotated values were kept in memory ONLY. Every restart, every
* `invalidateRenewals()` (re-login, account switch, revoke), and every CLI
* process therefore went back to the cookies the QR scan produced days ago —
* which the server may already have superseded. The local jar then looks
* signed in (the card shows an account, the file decrypts) while the upstream
* rejects turn after turn, and the user is asked to scan a QR code to fix a
* login that was never actually broken.
*
* Best effort by design: a failed write must never fail the turn, and the
* next rotation retries anyway. Changes are buffered and written once per
* batch so a long stream does not re-seal the file on every chunk.
*/
function persistRenewals(credentials) {
	const own = renewals.get(sessionKeyOf(credentials));
	if (own === void 0 || own.size === 0) return;
	if (renewalPersistScheduled) return;
	renewalPersistScheduled = true;
	queueMicrotask(() => {
		renewalPersistScheduled = false;
		try {
			const sealed = loadBrowserCredentials();
			if (sealed === void 0) return;
			if (sessionKeyOf(sealed) !== sessionKeyOf(credentials)) return;
			const merged = new Map(sealed.pairs);
			for (const [name, value] of own) merged.set(name, value);
			saveBrowserCredentials(merged, { keepQuarantine: true });
		} catch {}
	});
}
/** Guards {@link persistRenewals} against re-entrant scheduling. */
let renewalPersistScheduled = false;
/**
* Record rotated cookies (`x-ms-token`, `bd_sso_hi3jfd`) for the next request.
*
* `persist` is OPT-IN and only the real chat stream sets it. A rotation seen
* by a stop/break call or by an auxiliary probe is not evidence about the
* signed-in session, and writing it to disk from those paths would let a
* test or a one-off call rewrite the user's stored login.
*/
function absorbSetCookies(credentials, headers, epoch, persist = false) {
	if (epoch !== renewalEpoch) return;
	const key = sessionKeyOf(credentials);
	let bucket = renewals.get(key);
	if (bucket === void 0) {
		bucket = /* @__PURE__ */ new Map();
		renewals.set(key, bucket);
	}
	const msToken = headers.get("x-ms-token");
	if (msToken) bucket.set("msToken", msToken);
	const setCookie = headers.get("set-cookie");
	if (!setCookie) {
		if (msToken && persist) persistRenewals(credentials);
		return;
	}
	for (const part of setCookie.split(/,\s*(?=[A-Za-z0-9_-]+=)/)) {
		const [pair] = part.split(";");
		if (!pair) continue;
		const eq = pair.indexOf("=");
		if (eq <= 0) continue;
		const name = pair.slice(0, eq).trim();
		const value = pair.slice(eq + 1).trim();
		if (name && value) bucket.set(name, value);
	}
	if (persist) persistRenewals(credentials);
}
/** Cookie header with any rotated values overlaid. Values never leave memory. */
function applyRenewals(header) {
	if (renewals.size === 0) return header;
	const bucket = renewals.get(cookieValue(header, "sessionid") ?? header);
	if (bucket === void 0 || bucket.size === 0) return header;
	const pairs = /* @__PURE__ */ new Map();
	for (const part of header.split(/;\s*/)) {
		const eq = part.indexOf("=");
		if (eq > 0) pairs.set(part.slice(0, eq).trim(), part.slice(eq + 1));
	}
	for (const [name, value] of bucket) pairs.set(name, value);
	return [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}
/**
* Ask Doubao to stop generating the current turn server-side — the same
* request the web client's stop button sends (`cmd 2240`).
*
* Closing our socket does NOT stop the model: it keeps thinking and burning
* credits until the server-side turn ends on its own. `reply_msg_id` must be
* the USER question message id captured from this turn's `SSE_ACK`
* (`query_list[0].question_id`); `message_id` stays empty per the wire
* format. Fire-and-forget from the caller's view — rejects so the caller can
* log, never throws into a response path it has already left.
*/
async function stopGeneration(credentials, ids) {
	const msToken = credentials.pairs.get("msToken");
	const url = buildQueryUrl(BREAK_STREAM_ENDPOINT, msToken);
	const headers = buildHeaders(credentials, { "content-type": "application/json; encoding=utf-8" });
	delete headers["last-event-id"];
	const epoch = renewalEpoch;
	const res = await fetch(url, {
		method: "POST",
		headers,
		body: JSON.stringify({
			cmd: 2240,
			uplink_body: { break_stream_msg_uplink_body: {
				reply_msg_id: ids.questionId,
				message_id: "",
				conversation_id: ids.conversationId,
				conversation_type: 3,
				break_reason: 7
			} },
			sequence_id: randomUUID(),
			channel: 2,
			version: "1"
		}),
		signal: AbortSignal.timeout(STOP_GENERATION_TIMEOUT_MS)
	});
	absorbSetCookies(credentials, res.headers, epoch);
	const text = await res.text();
	if (!res.ok) throw new Error(`Doubao break_stream_msg failed with HTTP ${res.status}.`);
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("Doubao break_stream_msg returned a non-JSON response.");
	}
	if (parsed.status_code !== 0) throw new Error(`Doubao break_stream_msg refused to stop the turn (status_code=${String(parsed.status_code)}).`);
}
/**
* 豆包「项目」接口。
*
* 会话与项目的绑定发生在**创建时**：新建会话的 `/chat/completion` 请求在
* `option.conversation_init_option.project_id` 里带上项目 id（并重复在
* `ext.general_task_param.task_input_json.project_context`）。事后调用
* `move_conversation` 补挂会被服务端以 712017004（违反约束条件）拒绝——
* 2026-11-29 实测，所以归档只能走「出生即在项目内」，不能靠搬。
*/
const PROJECT_LIST_ENDPOINT = "https://www.doubao.com/im/project/list";
/** Create a project (cmd 4600). Verified 2026-11-29 against the live account. */
const PROJECT_CREATE_ENDPOINT = "https://www.doubao.com/im/project/create";
/** Delete a project (cmd 4602). */
const PROJECT_DELETE_ENDPOINT = "https://www.doubao.com/im/project/delete";
/** Own timeout for project calls: they are housekeeping, never on the turn's path. */
const PROJECT_REQUEST_TIMEOUT_MS = 8e3;
/**
* POST one `/im/*` command and return its `downlink_body`.
*
* The captured browser request carries `content-type: application/json;
* encoding=utf-8`; the plain `application/json` that `buildHeaders` defaults to
* is rejected with `712012002 不支持编码类型`, so the suffix is mandatory here.
*/
async function postImCommand(credentials, endpoint, cmd, uplinkKey, uplinkBody, options = {}) {
	const url = buildQueryUrl(endpoint, credentials.pairs.get("msToken"));
	const headers = buildHeaders(credentials, { "content-type": "application/json; encoding=utf-8" });
	delete headers["last-event-id"];
	const epoch = renewalEpoch;
	const timeout = AbortSignal.timeout(PROJECT_REQUEST_TIMEOUT_MS);
	const signal = options.signal === void 0 ? timeout : AbortSignal.any([options.signal, timeout]);
	const res = await fetch(url, {
		method: "POST",
		headers,
		body: JSON.stringify({
			cmd,
			uplink_body: { [uplinkKey]: uplinkBody },
			sequence_id: randomUUID(),
			channel: 2,
			version: "1"
		}),
		signal
	});
	absorbSetCookies(credentials, res.headers, epoch);
	const text = await res.text();
	if (!res.ok) throw new Error(`Doubao ${endpoint} failed with HTTP ${res.status}.`);
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`Doubao ${endpoint} returned a non-JSON response.`);
	}
	if (parsed.status_code !== 0) throw new Error(`Doubao ${endpoint} refused (status_code=${String(parsed.status_code)} ${parsed.status_desc ?? ""}).`);
	return parsed.downlink_body ?? {};
}
async function listProjects(credentials, options = {}) {
	const downlink = (await postImCommand(credentials, PROJECT_LIST_ENDPOINT, 4605, "list_projects_uplink_body", {
		limit: 50,
		include_invisible_projects: true,
		sort_type: 1,
		group_conversation_filter_param: { exclude_archive: true }
	}, options)).list_projects_downlink_body;
	return (Array.isArray(downlink?.projects) ? downlink.projects : []).flatMap((row) => {
		if (row === null || typeof row !== "object") return [];
		const record = row;
		if (typeof record.project_id !== "string") return [];
		if (record.status !== void 0 && Number(record.status) !== 1) return [];
		return [{
			projectId: record.project_id,
			name: typeof record.name === "string" ? record.name : "",
			conversationCount: Number(record.conversation_count ?? 0) || 0
		}];
	});
}
/**
* Create a project and return its id.
*
* cmd 4600 / `create_project_uplink_body` with just `{ name }`: the server fills
* in `display_order`, `ccm_*` and the rest itself. The created row comes back
* under `create_project_downlink_body.project`, which is the only place the new
* id appears.
*/
async function createProject(credentials, name, options = {}) {
	const trimmed = name.trim();
	if (trimmed === "") throw new Error("项目名不能为空。");
	const project = (await postImCommand(credentials, PROJECT_CREATE_ENDPOINT, 4600, "create_project_uplink_body", { name: trimmed }, options)).create_project_downlink_body?.project;
	if (typeof project?.project_id !== "string") throw new Error("豆包创建了项目但没有返回 project_id。");
	return {
		projectId: project.project_id,
		name: typeof project.name === "string" ? project.name : trimmed,
		conversationCount: 0
	};
}
/** Delete one project (cmd 4602). Only used by tests and explicit cleanup. */
async function deleteProject(credentials, projectId, options = {}) {
	if ((await postImCommand(credentials, "https://www.doubao.com/im/project/delete", 4602, "delete_project_uplink_body", { project_id: projectId }, options)).delete_project_downlink_body?.success !== true) throw new Error("豆包拒绝删除该项目（success 不是 true）。");
}
/**
* Find a project by its exact display name, creating it when missing.
*
* This is the "配置一次名字就够" path: the user names the target project once
* (`projectName` / `DSH_DOUBAO_PROJECT_NAME`) and the plugin adopts the id the
* account already has, or makes the project on first use — so a fresh install
* does not need the id pasted in from a browser session.
*/
async function ensureProject(credentials, name, options = {}) {
	const trimmed = name.trim();
	if (trimmed === "") throw new Error("项目名不能为空。");
	const existing = (await listProjects(credentials, options)).find((project) => project.name === trimmed);
	if (existing !== void 0) return {
		project: existing,
		created: false
	};
	return {
		project: await createProject(credentials, trimmed, options),
		created: true
	};
}
async function consumeStream(response, callbacks) {
	const reader = response.body?.getReader();
	if (!reader) throw new DoubaoUpstreamError("Doubao returned an empty response body.");
	/**
	* Silence watchdogs.
	*
	* Measured 2026-11-29 on an otherwise healthy session: one short turn out of
	* six sat 83 s before the first byte, and a long DeepSeek turn took 28 s to its
	* first token. Without a deadline those sit on `reader.read()` forever —
	* `fetch` has no receive timeout of its own, and a stalled socket never errors.
	* Two budgets, both env-tunable, 0 disables the watchdog:
	*   FIRST_EVENT   nothing at all has arrived yet (thinking/prefill is silent)
	*   IDLE          frames arrived, then the stream went quiet
	*/
	const firstEventMs = envDuration("DSH_DOUBAO_FIRST_EVENT_MS", 12e4);
	const idleMs = envDuration("DSH_DOUBAO_IDLE_MS", 24e4);
	const texts = [];
	/** Text carried by STREAM_MSG_NOTIFY instead of by chunk deltas. */
	const notifyTexts = [];
	/** Generated images, in arrival order (may repeat a task while it streams). */
	const images = [];
	/** Private reasoning (deep-think turns), kept out of the answer. */
	const reasoningParts = [];
	/**
	* Reasoning deltas are the ONLY thing this guard sees: repetition in the
	* answer body is normal (code blocks, enumerations), and cutting those would
	* destroy a perfectly good reply.
	*/
	const thinkingGuard = thinkingGuardEnabled() ? createThinkingLoopGuard() : void 0;
	/** Set once the guard speaks; the reasoning is then closed for this turn. */
	let thinkingLooped = false;
	/**
	* Stop relaying a reasoning stream that has stopped saying anything new.
	*
	* Returns `true` once, on the transition: the caller forwards a single note
	* so the user learns WHY the thinking stopped instead of watching it freeze,
	* and nothing more is relayed for the rest of this turn. The upstream turn is
	* deliberately NOT cancelled — Doubao can still finish and answer, and killing
	* the socket would throw away an answer already on its way.
	*/
	const relayThinking = (piece) => {
		if (thinkingLooped || piece === "") return;
		if (thinkingGuard?.observe(piece) === true) {
			thinkingLooped = true;
			const note = "\n\n⚠️ 思考陷入重复，已停止展示（本轮未中止，仍在生成回答）。\n若回答也停在原地，可降低思考档位或换个模型重试。";
			reasoningParts.push(note);
			if (callbacks?.onThinking) callbacks.onThinking(note);
			return;
		}
		reasoningParts.push(piece);
		if (callbacks?.onThinking) callbacks.onThinking(piece);
	};
	/** Shared per-stream state across `10040` / `10000` / `CHUNK_DELTA` frames. */
	const blockState = createBlockCollectState();
	let conversationId;
	let messageId;
	/**
	* USER question id from SSE_ACK, kept apart from `messageId` (later frames
	* overwrite that with the assistant reply id): break_stream_msg addresses
	* the turn by the question id, never by the reply.
	*/
	let questionId;
	let model;
	let thinking = false;
	let lastEventId;
	let ended = false;
	/**
	* Every event name seen, in arrival order (deduped).
	*
	* Task mode answers with a richer event vocabulary than chat, so an empty
	* completion is usually "the text lives in an event we do not harvest yet"
	* rather than "the server said nothing". Naming the events turns an opaque
	* failure into a next step.
	*/
	function toFiniteNumber(value) {
		if (typeof value === "number") return Number.isFinite(value) ? value : void 0;
		if (typeof value === "string" && value.trim() !== "") {
			const parsed = Number(value);
			return Number.isFinite(parsed) ? parsed : void 0;
		}
	}
	function parseJsonObject(value) {
		if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
		if (typeof value !== "string" || value.trim() === "") return void 0;
		try {
			const parsed = JSON.parse(value);
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
		} catch {}
	}
	function parseContextWindowUsage(raw) {
		const obj = parseJsonObject(raw);
		if (obj === void 0) return void 0;
		const systemPrompt = toFiniteNumber(obj.system_prompt);
		const messages = toFiniteNumber(obj.messages);
		const skills = toFiniteNumber(obj.skills);
		const tools = toFiniteNumber(obj.tools);
		const totalWindowSize = toFiniteNumber(obj.total_window_size);
		if (systemPrompt === void 0 && messages === void 0 && skills === void 0 && tools === void 0 && totalWindowSize === void 0) return;
		const s = Math.max(0, systemPrompt ?? 0);
		const m = Math.max(0, messages ?? 0);
		const k = Math.max(0, skills ?? 0);
		const t = Math.max(0, tools ?? 0);
		return {
			systemPrompt: s,
			messages: m,
			skills: k,
			tools: t,
			totalWindowSize: Math.max(0, totalWindowSize ?? 0),
			totalUsed: s + m + k + t
		};
	}
	function collectTelemetryFromExt(ext, target) {
		const record = parseJsonObject(ext);
		if (record === void 0) return;
		const contextWindow = parseContextWindowUsage(record.context_window_usage);
		if (contextWindow !== void 0) target.contextWindowUsage = contextWindow;
		const teaCost = parseJsonObject(record.tea_tags_time_cost);
		if (teaCost !== void 0) {
			const ack = toFiniteNumber(teaCost.ack_cost_time);
			if (ack !== void 0 && ack >= 0) target.ackCostMs = ack;
			const firstPacket = toFiniteNumber(teaCost.first_packet_cost_time);
			if (firstPacket !== void 0 && firstPacket >= 0) target.firstPacketCostMs = firstPacket;
		}
		const finishTime = toFiniteNumber(record.finish_time_ms);
		if (finishTime !== void 0 && finishTime >= 0) target.finishTimeMs = finishTime;
		if (typeof record.finish_reason_chat === "string" && record.finish_reason_chat !== "") target.finishReasonChat = record.finish_reason_chat;
	}
	function collectTelemetry(payload, target) {
		if (payload === null || typeof payload !== "object") return;
		const record = payload;
		collectTelemetryFromExt(record.ext, target);
		collectTelemetryFromExt(record.content?.ext, target);
		collectTelemetryFromExt(record.message?.ext, target);
		if (Array.isArray(record.patch_op)) for (const op of record.patch_op) collectTelemetryFromExt(op?.patch_value?.ext, target);
	}
	const events = /* @__PURE__ */ new Set();
	/** The agent that served this turn, when the server names one. */
	let intentionAgent;
	/** Server-side timing & context window telemetry harvested across SSE frames. */
	const telemetry = {};
	/**
	* `expose_reason` of a task turn whose runtime was unreachable.
	*
	* Recorded instead of surfacing its placeholder text (「出了点问题，请稍后重试。」),
	* which reads like a transient glitch and hides the actual cause.
	*/
	let taskAgentError;
	const handle = (frame) => {
		const name = frame.event ?? "";
		if (name) events.add(name);
		if (name && callbacks?.onEvent) callbacks.onEvent(name);
		if (frame.id) lastEventId = frame.id;
		if (!frame.data) return;
		let payload;
		try {
			payload = JSON.parse(frame.data);
		} catch {
			return;
		}
		collectTelemetry(payload, telemetry);
		if (name === "STREAM_ERROR") {
			const record = payload;
			const code = record.error_code;
			const message = record.error_msg ?? "unknown stream error";
			/**
			* 710022004 is the risk-control UMBRELLA code, not the slider itself.
			*
			* The server says which meaning it is in `extra.decision`:
			*   { from: 'shark_admin', type: 'verify', subtype: 'slide' }  → a real CAPTCHA
			* and a payload with NO decision block is upstream throttling (model-level
			* or account-level rate limiting). Reading the bare code as "slider" sent
			* users to complete a challenge that was never asked for, so the two are
			* split here and only the graded evidence counts as `rateLimited`.
			*/
			const decision = record.extra?.decision;
			const rateLimited = decision !== void 0 && decision !== null && typeof decision === "object" && decision.type === "verify" && decision.subtype === "slide" || code !== 710022004 && /rate limit/i.test(message);
			if (isContentModerationNotice(message)) throw new DoubaoUpstreamError(`豆包内容审核拦截了这条消息：${message}`, code, false, { kind: "content_blocked" });
			if (rateLimited) throw new DoubaoUpstreamError("豆包要求滑块人机验证（710022004）。请在官方页面人工完成验证后重试——插件不会也无法绕过。如果随后被本地冷却拦住，完成验证后运行 dsh-connect-doubao-doctor --resume 立即解除。", code, true);
			if (code === CODE_RATE_LIMITED) throw new DoubaoUpstreamError("豆包在这个账号上限制了本轮请求（710022004，服务端未给出滑块判定，属于上游限流）。常见原因是额度接近用尽或请求过于频繁，去过滑块并不会改善。请稍等几分钟再试，或换用账号池里的其他账号。", code, false);
			throw new DoubaoUpstreamError(`Doubao stream error ${code ?? "?"}: ${message}`, code, false);
		}
		if (name === "SSE_ACK") {
			const ack = payload;
			conversationId = ack.ack_client_meta?.conversation_id ?? conversationId;
			questionId = ack.query_list?.[0]?.question_id ?? questionId;
			messageId = ack.query_list?.[0]?.question_id ?? messageId;
			callbacks?.onTurnIds?.({
				conversationId,
				questionId
			});
			return;
		}
		if (name === "FULL_MSG_NOTIFY" || name === "STREAM_MSG_NOTIFY") {
			const record = payload;
			messageId = record.message?.message_id ?? messageId;
			model = model ?? extractModel(payload);
			thinking = thinking || extractThinking(payload);
			const ext = record.content?.ext ?? record.message?.ext ?? record.ext;
			if (ext !== void 0 && ext !== null && typeof ext === "object") {
				const agent = ext.intention_agent_name;
				if (typeof agent === "string" && agent !== "") intentionAgent = agent;
				const reason = ext.expose_reason;
				if (typeof reason === "string" && /agent_err_real_answer/.test(reason)) taskAgentError = reason;
			}
			if (name === "STREAM_MSG_NOTIFY") {
				thinking = thinking || extractThinking(payload);
				const acc = {
					answer: [],
					thinking: [],
					images
				};
				collectBlocks(record.content?.content_block, acc, blockState);
				const joinedAccThinking = acc.thinking.join("");
				const priorThinking = reasoningParts.join("");
				const growth = joinedAccThinking === "" ? "" : thinkingSnapshotDelta(priorThinking, joinedAccThinking);
				if (joinedAccThinking === "" || !priorThinking.startsWith(joinedAccThinking)) {
					if (growth !== "" && taskAgentError === void 0) relayThinking(growth);
				}
				for (const piece of acc.answer) {
					if (!piece) continue;
					notifyTexts.push(piece);
					if (taskAgentError === void 0 && callbacks?.onText) callbacks.onText(piece, "notify");
				}
			}
			return;
		}
		if (name === "STREAM_CHUNK" || name === "CHUNK_DELTA") {
			model = model ?? extractModel(payload);
			thinking = thinking || extractThinking(payload);
			const acc = {
				answer: [],
				thinking: [],
				images
			};
			collectBlocks(payload, acc, blockState);
			for (const piece of acc.thinking) {
				if (!piece) continue;
				relayThinking(piece);
			}
			for (const text of acc.answer) {
				if (!text) continue;
				if (callbacks?.onText) callbacks.onText(text, "chunk");
				texts.push(text);
			}
			return;
		}
		if (name === "SSE_REPLY_END") ended = true;
	};
	try {
		for await (const frame of readFrames(reader, {
			firstEventMs,
			idleMs
		})) {
			handle(frame);
			if (ended) break;
		}
	} catch (error) {
		if (error instanceof StreamSilenceError) throw new DoubaoUpstreamError(error.message, void 0, false, { kind: "network" });
		throw error;
	}
	const chunkText = texts.join("");
	const text = trimLeadingWhitespace(assembleReplyText(notifyTexts.join(""), chunkText));
	if (taskAgentError !== void 0) throw new DoubaoUpstreamError(`Doubao accepted the task but its executing runtime was unreachable (${taskAgentError}). The 「工作任务」 runtime is attached by the desktop client; without it the agent has nowhere to run.`, CODE_TASK_RUNTIME_UNAVAILABLE);
	if (settleStream({
		terminated: ended,
		sawContent: texts.length > 0 || notifyTexts.length > 0 || images.length > 0,
		sawToolCall: false
	}).truncated) {
		const received = texts.join("").length + notifyTexts.join("").length;
		throw new DoubaoUpstreamError(`Doubao closed the stream before the reply finished${received > 0 ? ` after ${received} characters` : ""}; the answer is incomplete. Retry the turn.`, void 0, false, { truncated: true });
	}
	if (isContentModerationNotice(text)) throw new DoubaoUpstreamError(`豆包内容审核拦截了这条消息：${text}`, void 0, false, { kind: "content_blocked" });
	const uniqueImages = [...new Map(images.map((image) => [image.url, image])).values()];
	if (!text && uniqueImages.length === 0) {
		const seen = [...events];
		throw new DoubaoUpstreamError(`Doubao returned an empty completion${lastEventId ? ` (last event id ${lastEventId})` : ""}${seen.length > 0 ? `; events seen: ${seen.join(", ")}` : "; no events at all"}.`);
	}
	return {
		text,
		...model !== void 0 ? { model } : {},
		...conversationId !== void 0 ? { conversationId } : {},
		...messageId !== void 0 ? { messageId } : {},
		...reasoningParts.length > 0 ? { reasoningText: reasoningParts.join("") } : {},
		...intentionAgent !== void 0 ? { intentionAgent } : {},
		...Object.keys(telemetry).length > 0 ? { telemetry } : {},
		images: uniqueImages,
		thinking: thinking || blockState.sawThinkingBlock === true || reasoningParts.length > 0
	};
}
/**
* Join the two halves of a reply.
*
* The opening of every answer arrives in STREAM_MSG_NOTIFY and the remainder as
* patch deltas in STREAM_CHUNK. Reading only the chunks swallowed the first
* character of EVERY reply — 「1+1等于2。」 came back as 「+1等于2。」, 「我是豆包」
* as 「是豆包」 — and nothing failed loudly, which is exactly why it survived.
*
* A cumulative chunk stream (one that re-sends what was already delivered)
* already starts with the notification text; that case is detected rather than
* concatenated twice. Exported so the rule can be tested without a live stream.
*/
function assembleReplyText(notifyText, chunkText) {
	if (notifyText === "") return chunkText;
	if (chunkText === "") return notifyText;
	return chunkText.startsWith(notifyText) ? chunkText : notifyText + chunkText;
}
/**
* Trim leading whitespace from an assembled reply.
*
* NOTE ON THE NAME: this used to be called `stripPromptEcho` and claimed to
* remove the echoed user prompt. It does not, and it never did — the echo is
* handled where it actually occurs (`assembleReplyText`, which detects a
* cumulative chunk stream instead of concatenating the opening twice). All this
* function does is drop the padding Doubao sometimes puts before the first
* token; keeping the old name meant the real echo fix looked redundant and a
* future reader could "simplify" it away.
*/
function trimLeadingWhitespace(raw) {
	return raw.trimStart();
}
/**
* Collect a complete reply. Convenience wrapper over `streamChat` for callers
* that do not need incremental deltas.
*/
async function chat(prompt, options = {}) {
	return streamChat(prompt, options);
}
/** The server's business code for "this session is not valid". */
const CODE_SESSION_DEAD = 710012001;
/** The server's business code for a risk-control slider challenge. */
const CODE_RATE_LIMITED = 710022004;
/**
* `block_type` of the deep-think container.
*
* A 深度思考 turn opens one `10040` block (the 「正在思考 / 已完成思考」 shell) and
* then streams the reasoning as `10000` blocks whose `parent_id` is its id.
* Captured 2026-10-23.
*/
const THINKING_BLOCK_TYPE = 10040;
/**
* The server's business code when a 「工作任务」 was accepted but its executing
* runtime could not be reached (`expose_reason: agent_err_real_answer`).
*
* This is the signature of "the mode is right, the local runtime is not
* attached" — the desktop client's CUA runtime registers itself; an external
* client has nothing to register, so the agent has nowhere to run.
*/
const CODE_TASK_RUNTIME_UNAVAILABLE = 710010702;
/**
* The server's business code for "common invalid param".
*
* Observed on a CONTINUATION turn whose remembered `conversation_id` the
* server no longer accepts (the thread expired or was deleted upstream): the id
* is the only parameter that differs from a fresh-conversation request, and the
* same request then fails identically on every retry.
*/
const CODE_INVALID_PARAM = 710020202;
/**
* Whether the upstream rejected the request parameters outright.
*
* Callers that were continuing a remembered conversation should drop the id
* after this failure — keeping it would repeat the same rejection for the rest
* of the session TTL instead of opening a fresh thread on the next turn.
* of the session TTL instead of opening a fresh thread.
*/
function isInvalidParamFailure(error) {
	return error instanceof DoubaoUpstreamError && error.code === CODE_INVALID_PARAM;
}
/** The server's business code for 「违反约束条件」, i.e. this project id is refused. */
const CODE_PROJECT_CONSTRAINT = 712017004;
/**
* Whether the server refused the PROJECT binding rather than the turn.
*
* 712017004 answers a `conversation_init` whose `project_id` the signed-in account
* cannot open -- another account's project, or one deleted since. It is the only
* failure that proves the configured id itself is wrong, which is why it alone
* demotes the id: the risk (710022004), quota and network classes all describe the
* turn or the account, and demoting on those would silently move every later
* conversation out of a project that is perfectly fine.
*/
function isProjectRejectedFailure(error) {
	return error instanceof DoubaoUpstreamError && error.code === CODE_PROJECT_CONSTRAINT;
}
/**
* Map one upstream error onto its class.
*
* Order matters: the explicit evidence (code, hint, HTTP status) is consulted
* before the generic `upstream` bucket, and the old catch-all was wrong — every
* unrecognised failure was reported as `network`, i.e. "check your connection",
* for HTTP 400s and business errors that a retry cannot fix.
*/
function classifyDoubaoFailure(error) {
	if (error.kindHint !== void 0) return error.kindHint;
	if (error.rateLimited) return "rate_limited";
	if (error.code === CODE_TASK_RUNTIME_UNAVAILABLE) return "task_runtime_unavailable";
	if (error.code === CODE_SESSION_DEAD) return "session_dead";
	if (error.code === CODE_PROJECT_CONSTRAINT) return "project_rejected";
	if (error.httpStatus === 401) return "session_dead";
	if (error.httpStatus === 403) return "rate_limited";
	if (error.httpStatus === 429) return "quota_exhausted";
	if (error.transport) return "network";
	return "upstream";
}
/**
* Whether the host should retry this failure.
*
* Deliberately narrow. Re-sending a turn costs quota AND opens a server-side
* thread, so only a failure that provably never produced an answer qualifies:
* a transport error before any bytes, or a 5xx. A truncated stream is NOT
* retryable here — the retry would be a fresh conversation that silently
* abandons the half-received one, so the user is told instead.
*/
function isRetryableFailure(error) {
	if (!(error instanceof DoubaoUpstreamError)) return false;
	if (error.transport) return true;
	if (error.httpStatus !== void 0) return error.httpStatus >= 500;
	return false;
}
/**
* User-facing text per class.
*
* The slider wording matters: it is the one failure the user can actually fix,
* and the only place they can fix it is the Doubao desktop client — retrying
* from the Harness will never clear it.
*/
const DOUBAO_ERROR_HINTS = {
	rate_limited: "豆包返回了滑块人机验证判定（710022004 + extra.decision 的 verify/slide）—— 插件不会也无法绕过。先对齐网页身份（多数情况就是它引起的）：dsh-connect-doubao-doctor --fingerprint，再 --resume 解除本地冷却；仍被要求验证时用 --verify 打开官方页面人工过滑块；想彻底避开就用 --relay on 让对话请求走真实浏览器。",
	quota_exhausted: "豆包额度已用尽。请等待额度窗口重置，或在豆包客户端查看「订阅与额度管理」。",
	session_dead: "豆包登录态失效。请在豆包客户端重新登录，然后重试。",
	network: "连接豆包失败（网络或超时）。请检查网络后重试。",
	task_runtime_unavailable: "豆包把这个账号路由到了「工作任务」代理，而该任务的执行运行时只存在于豆包客户端进程里，外部客户端接不上。请打开豆包客户端，把输入框上方的开关切回「对话」，然后重试；需要多步执行的话，交给 DSH 自己的工具来做。",
	upstream: "豆包返回了错误响应（不是网络问题，重试通常无效）。如果错误里带 710022004 但服务端没有给出滑块判定（extra.decision 缺失），那更可能是上游限流：换一个模型或等几分钟再试，不必去过滑块。",
	project_rejected: "豆包拒绝了配置里的「项目」（712017004）：这个 projectId 属于另一个账号，或该项目已被删除。事后无法把会话移进项目，所以本轮也不会自动重试。只填 projectName（插件会按名字重新解析）或清空两项即可恢复；换号后尤其要检查这里。",
	content_blocked: "豆包的内容审核拦截了这条消息 —— 不是网络、额度或滑块风控的问题。插件不会也无法绕过内容审核。请换一种表达、或把问题拆小后重试；如果是误判，在豆包客户端长按该条消息 →「反馈与举报」。反复触发可能导致账号被限制。",
	context_overflow: "这次请求的内容超过了豆包单次请求上限（256 KiB 的 UTF-8 文本，约 26 万 ASCII 字符）。请压缩上下文或缩短单条消息后重试；DSH 通常会自动压缩并重发。"
};
/**
* Whether a text is Doubao's content-moderation notice rather than an answer.
*
* Deliberately narrow: a model that EXPLAINS the notice (a user asking
* 「这句提示是什么意思」) quotes it inside a normal reply, and turning that reply
* into an error would be worse than showing it. Both a head that names the
* message as violating and the appeal hint are required, and the text must be
* short — the real notice is one sentence.
*/
function isContentModerationNotice(text) {
	const trimmed = text.trim();
	if (trimmed === "" || trimmed.length > 200) return false;
	const flagged = /涉嫌违反|违反[^。！？\n]{0,6}使用规范/.test(trimmed);
	const appeal = /反馈与举报/.test(trimmed);
	const instruction = /长按|本条消息|该内容|这条消息/.test(trimmed);
	return flagged && appeal && instruction;
}
/** Build a user-facing message for a Doubao failure. */
/**
* Whether a failure is the server's slider challenge itself.
*
* Excludes the local cooldown: a turn the plugin refused never reached the
* network, so it has nothing to recover and must not look like a challenge.
*/
function isRiskChallengeFailure(error) {
	if (!(error instanceof DoubaoUpstreamError)) return false;
	if (error.local) return false;
	return error.rateLimited;
}
function describeDoubaoFailure(error) {
	if (error instanceof DoubaoUpstreamError) {
		if (error.local) return `${error.message}（如果已经在官方页面完成过人机验证，运行 dsh-connect-doubao-doctor --resume 立即解除本地冷却。）`;
		return `${DOUBAO_ERROR_HINTS[classifyDoubaoFailure(error)]}（${error.message}）`;
	}
	return `豆包请求失败：${error?.message ?? String(error)}`;
}
/** Quick reachability probe that does not consume any inference quota. */
async function probeAccount(credentials) {
	if (!credentials.ok) return {
		ok: false,
		detail: credentials.reason ?? "no credentials"
	};
	const url = buildQueryUrl(ACCOUNT_ENDPOINT);
	const headers = buildHeaders(credentials);
	delete headers["content-type"];
	delete headers["last-event-id"];
	try {
		const response = await fetch(url, {
			method: "GET",
			headers
		});
		const payload = await response.json();
		if (!response.ok) return {
			ok: false,
			detail: `HTTP ${response.status}`
		};
		if (payload.data?.name) return {
			ok: true,
			detail: "signed in"
		};
		return {
			ok: false,
			detail: "session rejected by server"
		};
	} catch (error) {
		return {
			ok: false,
			detail: error.message
		};
	}
}
/**
* Read the signed-in account's stable id and display name.
*
* Only ever called for a READ-ONLY identity check: it spends no inference
* quota and changes nothing upstream. The user id is what lets the registry
* merge a repeated sign-in of the same account instead of growing a duplicate
* entry every time the user scans again.
*/
async function fetchAccountIdentity(credentials, options = {}) {
	if (!credentials.ok) return {
		userId: null,
		nickname: null
	};
	const url = buildQueryUrl(ACCOUNT_ENDPOINT);
	const headers = buildHeaders(credentials);
	delete headers["content-type"];
	delete headers["last-event-id"];
	try {
		const response = await fetch(url, {
			method: "GET",
			headers,
			...options.signal === void 0 ? {} : { signal: options.signal }
		});
		if (!response.ok) return {
			userId: null,
			nickname: null
		};
		const data = (await response.json()).data;
		if (data === void 0 || data === null) return {
			userId: null,
			nickname: null
		};
		const rawId = data.user_id_str ?? data.user_id ?? data.uid;
		const userId = typeof rawId === "string" && rawId !== "" ? rawId : typeof rawId === "number" && Number.isFinite(rawId) ? String(rawId) : null;
		const rawName = data.name ?? data.nickname;
		return {
			userId,
			nickname: typeof rawName === "string" && rawName.trim() !== "" ? rawName.trim() : null
		};
	} catch {
		return {
			userId: null,
			nickname: null
		};
	}
}
//#endregion
//#region src/doubao-activity.ts
/**
* Local activity log for the Doubao plugin.
*
* The card has always been able to say what the CURRENT state is; it had no
* way to say what HAPPENED. When a check-in silently failed, an account was
* switched by the pool, or an import rejected one of five sessions, the only
* evidence was a transient toast that vanished on the next poll.
*
* Design constraints, deliberately the same ones `dsh-doubao-dock` uses:
*
*  - **Metadata only.** No cookie, no header, no prompt, no reply text. The
*    log is safe to copy into an issue without leaking a session.
*  - **Bounded twice.** At most {@link MAX_ENTRIES} rows and
*    {@link MAX_BYTES} of UTF-8, whichever bites first. A log that can grow
*    without limit eventually fills the same disk it is meant to diagnose.
*  - **Never throws.** A failed append is swallowed: diagnostics must not be
*    able to break the feature they observe.
*
* @module dsh-connect-doubao-diy/activity
*/
const MAX_ENTRIES = 200;
const MAX_BYTES = 1048576;
const MAX_TITLE = 160;
const MAX_DETAIL = 500;
const MAX_LABEL$1 = 80;
const MAX_CODE = 80;
const MAX_SUGGESTION = 500;
let entries;
function activityPath() {
	return join(homeDir(), ".dsh", "doubao-activity.json");
}
/** Strip control characters and clamp to a byte budget a card can render. */
function clean(value, limit) {
	if (typeof value !== "string") return void 0;
	const stripped = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
	if (stripped === "") return void 0;
	return stripped.length > limit ? `${stripped.slice(0, limit - 1)}…` : stripped;
}
function byteLength(entry) {
	return Buffer.byteLength(JSON.stringify(entry), "utf8");
}
function load() {
	if (entries !== void 0) return entries;
	try {
		const raw = readFileSync(activityPath(), "utf8");
		const parsed = JSON.parse(raw);
		if (parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new Error("unsupported activity file");
		entries = parsed.entries.filter((entry) => typeof entry === "object" && entry !== null && typeof entry.id === "string" && typeof entry.time === "number" && typeof entry.title === "string").slice(0, MAX_ENTRIES);
		return entries;
	} catch (error) {
		if (error?.code !== "ENOENT") error.message;
		entries = [];
		return entries;
	}
}
function persist() {
	const current = entries ?? [];
	try {
		mkdirSync(join(homeDir(), ".dsh"), {
			recursive: true,
			mode: 448
		});
		const payload = JSON.stringify({
			version: 1,
			entries: current
		});
		const temp = `${activityPath()}.${process.pid}.tmp`;
		writeFileSync(temp, payload, { mode: 384 });
		renameSync(temp, activityPath());
	} catch {}
}
/** Append one row. Never throws; returns the stored entry for tests. */
function recordActivity(input) {
	const detail = clean(input.detail, MAX_DETAIL);
	const accountId = clean(input.accountId, MAX_LABEL$1);
	const accountLabel = clean(input.accountLabel, MAX_LABEL$1);
	const errorCode = clean(input.errorCode, MAX_CODE);
	const suggestion = clean(input.suggestion, MAX_SUGGESTION);
	const entry = {
		id: randomUUID(),
		time: Date.now(),
		category: input.category,
		outcome: input.outcome,
		source: input.source ?? "manual",
		title: clean(input.title, MAX_TITLE) ?? "未命名事件",
		...detail === void 0 ? {} : { detail },
		...accountId === void 0 ? {} : { accountId },
		...accountLabel === void 0 ? {} : { accountLabel },
		...errorCode === void 0 ? {} : { errorCode },
		...suggestion === void 0 ? {} : { suggestion },
		...typeof input.durationMs === "number" && Number.isFinite(input.durationMs) ? { durationMs: Math.max(0, Math.round(input.durationMs)) } : {}
	};
	const current = load();
	current.unshift(entry);
	while (current.length > MAX_ENTRIES) current.pop();
	let bytes = current.reduce((sum, row) => sum + byteLength(row), 0);
	while (current.length > 1 && bytes > MAX_BYTES) {
		const dropped = current.pop();
		if (dropped !== void 0) bytes -= byteLength(dropped);
	}
	persist();
	return entry;
}
/** Newest first. `onlyErrors` keeps `error` and `partial` rows. */
function listActivities(options = {}) {
	const limit = Math.min(MAX_ENTRIES, Math.max(1, Math.round(options.limit ?? 50)));
	const rows = load();
	return (options.onlyErrors === true ? rows.filter((entry) => entry.outcome === "error" || entry.outcome === "partial") : rows).slice(0, limit).map((entry) => ({ ...entry }));
}
function clearActivities() {
	entries = [];
	persist();
}
//#endregion
//#region src/doubao-accounts.ts
/**
* Multi-account registry.
*
* The plugin grew up on ONE sealed session. That is still the fallback, but the
* card now supports several accounts, a pool the request path may switch
* through when one runs out of quota, and an explicit export/import format.
*
* Storage split, on purpose:
*
*  - Metadata and sealed sessions live in `~/.dsh/doubao-accounts.json`
*    (0600, atomic replace). Each session is sealed with the same DPAPI /
*    AES-256-GCM primitive as the single-session file, so a copied file is
*    useless on another machine — unlike `dsh-doubao-dock`, which keeps
*    plaintext cookies in `state.json`.
*  - The legacy `doubao-credentials-browser.dpapi` is mirrored on sign-in and
*    read as a fallback, which keeps `doctor` and a fresh install working and
*    makes the upgrade lossless.
*
* Export is the ONE place plaintext leaves the process. An encrypted export
* would be portable only with a user password, and the dock's format (which
* this mirrors) is a plain JSON backup. The card labels it accordingly and the
* file is written by the browser, not by the server.
*
* @module dsh-connect-doubao-diy/accounts
*/
const ACCOUNTS_VERSION = 1;
const MAX_ACCOUNTS = 20;
const MAX_REGISTRY_BYTES = 4e6;
const MAX_BACKUP_BYTES = 2097152;
const CREDENTIAL_TTL_MS = 6e5;
const FAILURE_TTL_MS = 15e3;
const MAX_LABEL = 40;
let registryCache;
const credentialCache = /* @__PURE__ */ new Map();
let installed = false;
function registryPath() {
	return join(homeDir(), ".dsh", "doubao-accounts.json");
}
function emptyRegistry() {
	return {
		version: ACCOUNTS_VERSION,
		activeAccountId: null,
		autoSwitch: false,
		poolIds: [],
		accounts: []
	};
}
function isPairArray(value) {
	return Array.isArray(value) && value.every((entry) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && typeof entry[1] === "string");
}
function validateRegistry(value) {
	if (typeof value !== "object" || value === null) throw new Error("账号文件不是对象");
	const raw = value;
	if (raw.version !== ACCOUNTS_VERSION) throw new Error(`账号文件版本不支持（${String(raw.version)}）`);
	if (!Array.isArray(raw.accounts)) throw new Error("账号文件缺少 accounts");
	if (raw.accounts.length > MAX_ACCOUNTS) throw new Error("账号数量超过上限");
	const accounts = [];
	for (const entry of raw.accounts) {
		if (typeof entry !== "object" || entry === null) continue;
		const account = entry;
		if (typeof account.id !== "string" || account.id === "") continue;
		accounts.push({
			id: account.id,
			label: typeof account.label === "string" && account.label.trim() !== "" ? account.label.slice(0, MAX_LABEL) : "豆包账号",
			userId: typeof account.userId === "string" && account.userId !== "" ? account.userId : null,
			nickname: typeof account.nickname === "string" && account.nickname !== "" ? account.nickname : null,
			createdAt: typeof account.createdAt === "number" ? account.createdAt : Date.now(),
			source: account.source === "import" || account.source === "legacy" ? account.source : "browser",
			sealed: typeof account.sealed === "string" ? account.sealed : "",
			savedAt: typeof account.savedAt === "number" ? account.savedAt : Date.now()
		});
	}
	const ids = new Set(accounts.map((account) => account.id));
	const active = typeof raw.activeAccountId === "string" && ids.has(raw.activeAccountId) ? raw.activeAccountId : accounts[0]?.id ?? null;
	const poolIds = Array.isArray(raw.poolIds) ? [...new Set(raw.poolIds.filter((id) => typeof id === "string" && ids.has(id)))] : [];
	const autoSwitch = raw.autoSwitch === true && poolIds.length > 0;
	return {
		version: ACCOUNTS_VERSION,
		activeAccountId: active,
		autoSwitch,
		poolIds,
		accounts
	};
}
function readRegistry(force = false) {
	const path = registryPath();
	if (!existsSync(path)) {
		registryCache = void 0;
		return {
			ok: true,
			registry: void 0
		};
	}
	try {
		const stat = statSync(path);
		if (!force && registryCache !== void 0 && registryCache.mtimeMs === stat.mtimeMs && registryCache.at > 0) {
			if (registryCache.error !== void 0) return {
				ok: false,
				error: registryCache.error
			};
			return {
				ok: true,
				registry: registryCache.registry
			};
		}
		if (stat.size > MAX_REGISTRY_BYTES) throw new Error("账号文件超过 4 MB，已停止加载以保护原文件");
		const registry = validateRegistry(JSON.parse(readFileSync(path, "utf8")));
		registryCache = {
			at: Date.now(),
			mtimeMs: stat.mtimeMs,
			registry,
			error: void 0
		};
		return {
			ok: true,
			registry
		};
	} catch (error) {
		const message = `账号文件无法读取：${error.message}。为保护原数据已停止加载，请备份后修复 ${path}`;
		registryCache = {
			at: Date.now(),
			mtimeMs: -1,
			registry: void 0,
			error: message
		};
		return {
			ok: false,
			error: message
		};
	}
}
function writeRegistry(registry) {
	if (registry.accounts.length > MAX_ACCOUNTS) return {
		ok: false,
		error: `最多保存 ${MAX_ACCOUNTS} 个账号`
	};
	const payload = JSON.stringify({
		...registry,
		version: ACCOUNTS_VERSION
	});
	if (Buffer.byteLength(payload, "utf8") > MAX_REGISTRY_BYTES) return {
		ok: false,
		error: "账号文件超过 4 MB，拒绝写入"
	};
	try {
		mkdirSync(join(homeDir(), ".dsh"), {
			recursive: true,
			mode: 448
		});
		const temp = `${registryPath()}.${process.pid}.tmp`;
		writeFileSync(temp, payload, { mode: 384 });
		renameSync(temp, registryPath());
		const stat = statSync(registryPath());
		registryCache = {
			at: Date.now(),
			mtimeMs: stat.mtimeMs,
			registry,
			error: void 0
		};
		credentialCache.clear();
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			error: `账号文件写入失败：${error.message}`
		};
	}
}
/**
* Turn an opened blob into a usable session, or `undefined` when it is not one.
*
* Split out of {@link unsealSession} so the batched path below can apply exactly
* the same validation to a plaintext it did not unseal itself. Keeping one
* decoder is what stops "opened but incomplete" from meaning two different
* things on the single and batched paths.
*/
function decodeSession(plaintext) {
	try {
		const parsed = JSON.parse(plaintext.toString("utf8"));
		if (typeof parsed.header !== "string" || !isPairArray(parsed.pairs)) return void 0;
		const pairs = new Map(parsed.pairs);
		if (CORE_AUTH_COOKIE_NAMES.some((name) => !pairs.get(name))) return void 0;
		return {
			ok: true,
			header: parsed.header,
			pairs
		};
	} catch {
		return;
	}
}
function unsealSession(account) {
	if (account.sealed === "") return void 0;
	try {
		return decodeSession(unsealAccountSecret(Buffer.from(account.sealed, "base64")));
	} catch {
		return;
	}
}
function credentialsFromPairs(pairs) {
	return {
		ok: true,
		header: [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join("; "),
		pairs
	};
}
function failure(reason) {
	return {
		ok: false,
		header: "",
		pairs: /* @__PURE__ */ new Map(),
		reason
	};
}
function accountLabel(account) {
	return account.label;
}
/** Cached per-account unseal; a switch must not pay DPAPI again. */
function credentialsFor(account, force = false) {
	const cached = credentialCache.get(account.id);
	if (!force && cached !== void 0 && Date.now() - cached.at < cached.ttlMs) return cached.credentials;
	const credentials = unsealSession(account) ?? failure(`账号「${accountLabel(account)}」的登录已失效，请在豆包卡片里重新登录，或切换到其他账号。`);
	credentialCache.set(account.id, {
		at: Date.now(),
		ttlMs: credentials.ok ? CREDENTIAL_TTL_MS : FAILURE_TTL_MS,
		credentials
	});
	return credentials;
}
function isFresh(accountId) {
	const cached = credentialCache.get(accountId);
	return cached !== void 0 && Date.now() - cached.at < cached.ttlMs;
}
/**
* Fill the credential cache for several accounts with ONE unseal.
*
* `credentialsFor` already caches per account, so a steady state costs nothing.
* The cost this removes is the cold one: the first turn after a restart, an
* export, or the accounts panel's 「刷新额度」 used to open every pool member
* with its own PowerShell child, and on Windows each of those blocks the event
* loop for the whole spawn. Reading a roster is a loop over accounts by nature,
* so it should be one process, not one per account.
*
* Only accounts whose cache entry has expired are opened, so calling this before
* every roster read stays free — and a blob that does not open is cached as the
* same failure `credentialsFor` would have produced, TTL included.
*/
function warmCredentials(accounts, force = false) {
	const pending = accounts.filter((account) => account.sealed !== "" && (force || !isFresh(account.id)));
	if (pending.length === 0) return;
	const opened = unsealAccountSecrets(pending.map((account) => Buffer.from(account.sealed, "base64")));
	pending.forEach((account, index) => {
		const plaintext = opened[index];
		const value = (plaintext === void 0 ? void 0 : decodeSession(plaintext)) ?? failure(`账号「${accountLabel(account)}」的登录已失效，请在豆包卡片里重新登录，或切换到其他账号。`);
		credentialCache.set(account.id, {
			at: Date.now(),
			ttlMs: value.ok ? CREDENTIAL_TTL_MS : FAILURE_TTL_MS,
			credentials: value
		});
	});
}
/**
* Warm the cache for every signed-in account.
*
* Exported for the accounts panel, whose 「刷新额度」 walks the whole list: doing
* the unseal up front turns N blocking child processes into one, and the loop
* below then reads straight from the cache.
*/
function prefetchAccountCredentials() {
	const read = readRegistry();
	if (!read.ok || read.registry === void 0) return;
	warmCredentials(read.registry.accounts);
}
/** Test hook / explicit refresh. */
function invalidateAccountCredentialCache() {
	credentialCache.clear();
}
function listAccounts() {
	const read = readRegistry();
	if (!read.ok) return {
		ok: false,
		accounts: [],
		activeAccountId: null,
		autoSwitch: false,
		poolIds: [],
		error: read.error
	};
	const registry = read.registry;
	if (registry === void 0) return {
		ok: true,
		accounts: [],
		activeAccountId: null,
		autoSwitch: false,
		poolIds: []
	};
	return {
		ok: true,
		accounts: registry.accounts.map((account) => ({
			id: account.id,
			label: account.label,
			nickname: account.nickname,
			userId: account.userId,
			createdAt: account.createdAt,
			source: account.source,
			active: account.id === registry.activeAccountId,
			inPool: registry.poolIds.includes(account.id),
			signedIn: account.sealed !== ""
		})),
		activeAccountId: registry.activeAccountId,
		autoSwitch: registry.autoSwitch,
		poolIds: registry.poolIds
	};
}
function activeAccountId() {
	const read = readRegistry();
	return read.ok ? read.registry?.activeAccountId ?? null : null;
}
function autoSwitchEnabled() {
	const read = readRegistry();
	return read.ok && read.registry?.autoSwitch === true;
}
/**
* The active account's session.
*
* `undefined` means "no registry yet, use the legacy single session"; a
* `{ok:false}` result is a registry that exists but cannot serve, which must
* NOT fall through to a stale legacy cookie.
*/
function activeAccountCredentials(force = false) {
	const read = readRegistry(force);
	if (!read.ok) return failure(read.error);
	const registry = read.registry;
	if (registry === void 0) return void 0;
	if (registry.accounts.length === 0) return failure("还没有豆包账号。请在豆包卡片里点「重新登录」扫码一次。");
	const active = registry.accounts.find((account) => account.id === registry.activeAccountId) ?? registry.accounts[0];
	if (active === void 0) return failure("账号列表为空，请重新登录。");
	return credentialsFor(active, force);
}
function loadAccountCredentials(id, force = false) {
	const read = readRegistry(force);
	if (!read.ok) return failure(read.error);
	const account = read.registry?.accounts.find((entry) => entry.id === id);
	if (account === void 0) return void 0;
	return credentialsFor(account, force);
}
/**
* Active account first, then the pool in selection order.
*
* Only signed-in accounts are returned: a revoked row must never be a
* failover target. When auto-switch is off this still returns the active
* account, which lets the request path share one roster builder.
*/
function accountCandidates() {
	const read = readRegistry();
	if (!read.ok || read.registry === void 0) return [];
	const { registry } = read;
	const order = registry.autoSwitch ? [...registry.activeAccountId === null ? [] : [registry.activeAccountId], ...registry.poolIds] : registry.activeAccountId === null ? [] : [registry.activeAccountId];
	const seen = /* @__PURE__ */ new Set();
	const ordered = [];
	for (const id of order) {
		if (seen.has(id)) continue;
		seen.add(id);
		const account = registry.accounts.find((entry) => entry.id === id);
		if (account !== void 0) ordered.push(account);
	}
	warmCredentials(ordered);
	const candidates = [];
	for (const account of ordered) {
		const credentials = credentialsFor(account);
		if (!credentials.ok) continue;
		candidates.push({
			id: account.id,
			label: account.label,
			credentials
		});
	}
	return candidates;
}
function nextLabel(registry) {
	return `豆包账号 ${registry.accounts.length + 1}`;
}
/**
* Record a session on an account, sealing it now or deferring it.
*
* Deferring exists for bulk import: sealing inline would spawn one PowerShell
* child per imported account, and the caller already knows it is about to seal
* all of them. Assignment order is preserved, so two entries that land on the
* same row still end up with the last one's session.
*/
function applySeal(account, header, pairs, savedAt, pending) {
	const plaintext = Buffer.from(JSON.stringify({
		header,
		pairs,
		savedAt
	}), "utf8");
	if (pending !== void 0) {
		pending.push({
			account,
			plaintext
		});
		return;
	}
	account.sealed = sealAccountSecret(plaintext).toString("base64");
}
/** Seal every deferred session in one pass. Throws if any seal fails. */
function sealPending(pending) {
	if (pending.length === 0) return;
	const sealed = sealAccountSecrets(pending.map((entry) => entry.plaintext));
	pending.forEach((entry, index) => {
		entry.account.sealed = sealed[index]?.toString("base64") ?? "";
	});
}
function mergeAccount(registry, input, pending) {
	let existing = input.userId === null ? void 0 : registry.accounts.find((account) => account.userId === input.userId);
	if (existing === void 0 && input.userId === null) existing = registry.accounts.find((account) => {
		const credentials = credentialsFor(account);
		return credentials.ok && credentials.header === input.header;
	});
	if (existing === void 0 && input.userId !== null) existing = registry.accounts.find((account) => account.source === "legacy" && account.userId === null);
	const savedAt = Date.now();
	if (existing !== void 0) {
		applySeal(existing, input.header, input.pairs, savedAt, pending);
		existing.savedAt = savedAt;
		existing.userId = input.userId;
		if (input.nickname !== null) existing.nickname = input.nickname;
		if (input.source === "browser") existing.source = "browser";
		return {
			account: existing,
			created: false
		};
	}
	const account = {
		id: randomUUID(),
		label: input.label?.trim().slice(0, MAX_LABEL) || input.nickname || nextLabel(registry),
		userId: input.userId,
		nickname: input.nickname,
		createdAt: savedAt,
		source: input.source,
		sealed: "",
		savedAt
	};
	applySeal(account, input.header, input.pairs, savedAt, pending);
	registry.accounts.push(account);
	return {
		account,
		created: true
	};
}
/**
* Persist a fresh QR sign-in and make it active.
*
* Called by the auth route AFTER the legacy file has been written, so a failure
* here cannot lose the session the scan just produced.
*/
async function registerLoggedInAccount(pairs, options = {}) {
	const read = readRegistry();
	if (!read.ok) return {
		ok: false,
		error: read.error
	};
	const registry = read.registry ?? emptyRegistry();
	const credentials = credentialsFromPairs(pairs);
	const identity = await fetchAccountIdentity(credentials, { signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(1e4) : void 0 });
	const entryPairs = [...pairs.entries()];
	const merged = mergeAccount(registry, {
		header: credentials.header,
		pairs: entryPairs,
		...options.label === void 0 ? {} : { label: options.label },
		userId: identity.userId,
		nickname: identity.nickname,
		source: "browser"
	});
	registry.activeAccountId = merged.account.id;
	if (registry.autoSwitch || registry.accounts.length === 1) {
		if (!registry.poolIds.includes(merged.account.id)) registry.poolIds.push(merged.account.id);
	}
	const written = writeRegistry(registry);
	if (!written.ok) return {
		ok: false,
		error: written.error
	};
	credentialCache.delete(merged.account.id);
	recordActivity({
		category: "account",
		outcome: "success",
		title: merged.created ? "新增账号" : "更新账号登录",
		detail: identity.nickname ?? merged.account.label,
		accountId: merged.account.id,
		accountLabel: merged.account.label
	});
	return {
		ok: true,
		id: merged.account.id,
		label: merged.account.label,
		created: merged.created
	};
}
function setActiveAccount(id, source = "manual") {
	const read = readRegistry();
	if (!read.ok) return {
		ok: false,
		error: read.error
	};
	const registry = read.registry;
	if (registry === void 0) return {
		ok: false,
		error: "还没有账号"
	};
	const account = registry.accounts.find((entry) => entry.id === id);
	if (account === void 0) return {
		ok: false,
		error: "账号不存在"
	};
	if (account.sealed === "") return {
		ok: false,
		error: "该账号需要重新登录后才能切换"
	};
	const previous = registry.accounts.find((entry) => entry.id === registry.activeAccountId);
	registry.activeAccountId = id;
	const written = writeRegistry(registry);
	if (!written.ok) return written;
	if (previous?.id !== id) recordActivity({
		category: "account",
		outcome: "success",
		title: "切换账号",
		detail: `${previous?.label ?? "—"} → ${account.label}`,
		accountId: id,
		accountLabel: account.label,
		source
	});
	return { ok: true };
}
function renameAccount(id, label) {
	const trimmed = label.trim().slice(0, MAX_LABEL);
	if (trimmed === "") return {
		ok: false,
		error: "备注不能为空"
	};
	const read = readRegistry();
	if (!read.ok) return {
		ok: false,
		error: read.error
	};
	const account = read.registry?.accounts.find((entry) => entry.id === id);
	if (account === void 0) return {
		ok: false,
		error: "账号不存在"
	};
	account.label = trimmed;
	const written = writeRegistry(read.registry);
	if (!written.ok) return written;
	recordActivity({
		category: "account",
		outcome: "info",
		title: "重命名账号",
		detail: trimmed,
		accountId: id,
		accountLabel: trimmed
	});
	return { ok: true };
}
function removeAccount(id) {
	const read = readRegistry();
	if (!read.ok) return {
		ok: false,
		error: read.error
	};
	const registry = read.registry;
	if (registry === void 0) return {
		ok: false,
		error: "还没有账号"
	};
	const index = registry.accounts.findIndex((entry) => entry.id === id);
	if (index < 0) return {
		ok: false,
		error: "账号不存在"
	};
	const [removed] = registry.accounts.splice(index, 1);
	registry.poolIds = registry.poolIds.filter((entry) => entry !== id);
	if (registry.activeAccountId === id) registry.activeAccountId = registry.accounts.find((entry) => entry.sealed !== "")?.id ?? registry.accounts[0]?.id ?? null;
	if (registry.poolIds.length === 0) registry.autoSwitch = false;
	const written = writeRegistry(registry);
	if (!written.ok) return written;
	credentialCache.delete(id);
	recordActivity({
		category: "account",
		outcome: "info",
		title: "移除账号",
		detail: removed?.label,
		accountId: id,
		accountLabel: removed?.label
	});
	return { ok: true };
}
function setAccountPool(input) {
	const read = readRegistry();
	if (!read.ok) return {
		ok: false,
		error: read.error
	};
	const registry = read.registry;
	if (registry === void 0) return {
		ok: false,
		error: "还没有账号"
	};
	const healthy = new Set(registry.accounts.filter((account) => account.sealed !== "").map((account) => account.id));
	const ids = [...new Set(input.ids.filter((id) => healthy.has(id)))];
	if (input.autoSwitch && ids.length === 0) return {
		ok: false,
		error: "自动切换至少需要勾选一个已登录账号"
	};
	registry.poolIds = ids;
	registry.autoSwitch = input.autoSwitch && ids.length > 0;
	const written = writeRegistry(registry);
	if (!written.ok) return written;
	recordActivity({
		category: "account",
		outcome: "info",
		title: "更新账号池",
		detail: registry.autoSwitch ? `自动切换已开启（${ids.length} 个账号）` : "自动切换已关闭",
		source: "manual"
	});
	return { ok: true };
}
/**
* A server rejection is about ONE session, not the account list.
*
* Drop that account's sealed copy, keep its label so the user knows which row
* needs a scan, and — when auto-switch is on — move to the next healthy pool
* member instead of failing every turn until a manual fix.
*/
function revokeAccountSession(id) {
	const read = readRegistry();
	if (!read.ok) return {
		revoked: null,
		switchedTo: null
	};
	const registry = read.registry;
	const target = registry?.accounts.find((account) => account.id === (id ?? registry.activeAccountId));
	if (registry === void 0 || target === void 0) return {
		revoked: null,
		switchedTo: null
	};
	target.sealed = "";
	target.savedAt = Date.now();
	let switchedTo = null;
	if (registry.activeAccountId === target.id) {
		const next = registry.poolIds.map((entry) => registry.accounts.find((account) => account.id === entry)).find((account) => account !== void 0 && account.id !== target.id && account.sealed !== "");
		if (registry.autoSwitch && next !== void 0) {
			registry.activeAccountId = next.id;
			switchedTo = next.id;
		}
	}
	writeRegistry(registry);
	credentialCache.delete(target.id);
	recordActivity({
		category: "account",
		outcome: "error",
		title: "登录态失效",
		detail: `${target.label} 已被服务器拒绝，需要重新登录`,
		accountId: target.id,
		accountLabel: target.label,
		suggestion: "在账号列表里重新登录该账号，或切换到其他账号。",
		source: "auto"
	});
	return {
		revoked: target.id,
		switchedTo
	};
}
function revokeActiveAccountSession() {
	return revokeAccountSession();
}
/**
* Plain-JSON backup, dock compatible in spirit: portable because it carries the
* cookies. The card warns before downloading; the file never reaches the server.
*/
function exportAccounts() {
	const read = readRegistry(true);
	const backup = {
		format: "dsh-connect-doubao-plus.accounts",
		version: 1,
		exportedAt: Date.now(),
		accounts: []
	};
	if (!read.ok || read.registry === void 0) return {
		backup,
		skipped: 0
	};
	let skipped = 0;
	warmCredentials(read.registry.accounts);
	for (const account of read.registry.accounts) {
		if (account.sealed === "") {
			skipped += 1;
			continue;
		}
		const credentials = credentialsFor(account);
		if (!credentials.ok) {
			skipped += 1;
			continue;
		}
		backup.accounts.push({
			label: account.label,
			header: credentials.header,
			pairs: [...credentials.pairs.entries()],
			savedAt: account.savedAt,
			userId: account.userId,
			nickname: account.nickname
		});
	}
	return {
		backup,
		skipped
	};
}
function parseBackup(input) {
	if (typeof input !== "object" || input === null) throw new Error("备份不是对象");
	const raw = input;
	if (raw.format !== "dsh-connect-doubao-plus.accounts") throw new Error("备份格式不匹配");
	if (raw.version !== 1) throw new Error("备份版本不支持");
	if (!Array.isArray(raw.accounts)) throw new Error("备份缺少 accounts");
	if (raw.accounts.length > MAX_ACCOUNTS) throw new Error(`一次最多导入 ${MAX_ACCOUNTS} 个账号`);
	const accounts = [];
	for (const entry of raw.accounts) {
		if (typeof entry !== "object" || entry === null) continue;
		const row = entry;
		if (typeof row.header !== "string" || !isPairArray(row.pairs)) continue;
		accounts.push({
			label: typeof row.label === "string" && row.label.trim() !== "" ? row.label.slice(0, MAX_LABEL) : "导入账号",
			header: row.header,
			pairs: row.pairs,
			savedAt: typeof row.savedAt === "number" ? row.savedAt : Date.now(),
			userId: typeof row.userId === "string" ? row.userId : null,
			nickname: typeof row.nickname === "string" ? row.nickname : null
		});
	}
	if (accounts.length === 0) throw new Error("备份里没有可导入的账号");
	if (Buffer.byteLength(JSON.stringify(accounts), "utf8") > MAX_BACKUP_BYTES) throw new Error("备份超过 2 MB");
	return {
		format: "dsh-connect-doubao-plus.accounts",
		version: 1,
		exportedAt: typeof raw.exportedAt === "number" ? raw.exportedAt : Date.now(),
		accounts
	};
}
/**
* Import a backup, verifying every session with the read-only identity endpoint
* before it is stored. An unchecked import would silently add dead rows that
* only surface on the next chat turn.
*/
async function importAccounts(input) {
	let backup;
	try {
		backup = parseBackup(input);
	} catch (error) {
		return {
			ok: false,
			added: 0,
			updated: 0,
			failed: [],
			error: error.message
		};
	}
	const read = readRegistry();
	if (!read.ok) return {
		ok: false,
		added: 0,
		updated: 0,
		failed: [],
		error: read.error
	};
	const registry = read.registry ?? emptyRegistry();
	let added = 0;
	let updated = 0;
	const failed = [];
	const pending = [];
	for (const entry of backup.accounts) {
		const pairs = new Map(entry.pairs);
		const missing = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name));
		if (missing.length > 0) {
			failed.push({
				label: entry.label,
				reason: `缺少 ${missing.join(", ")}`
			});
			continue;
		}
		const credentials = credentialsFromPairs(pairs);
		const identity = await fetchAccountIdentity(credentials, { signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(1e4) : void 0 });
		if (identity.userId === null) {
			failed.push({
				label: entry.label,
				reason: "会话无法通过服务器验证（可能已过期）"
			});
			continue;
		}
		if (mergeAccount(registry, {
			header: credentials.header,
			pairs: entry.pairs,
			label: entry.label,
			userId: identity.userId,
			nickname: identity.nickname ?? entry.nickname,
			source: "import"
		}, pending).created) added += 1;
		else updated += 1;
	}
	try {
		sealPending(pending);
	} catch (error) {
		return {
			ok: false,
			added: 0,
			updated: 0,
			failed,
			error: `登录态加密失败：${error.message}`
		};
	}
	if (registry.activeAccountId === null) registry.activeAccountId = registry.accounts.find((account) => account.sealed !== "")?.id ?? null;
	const written = writeRegistry(registry);
	if (!written.ok) return {
		ok: false,
		added: 0,
		updated: 0,
		failed,
		error: written.error
	};
	recordActivity({
		category: "account",
		outcome: failed.length === 0 ? "success" : added + updated > 0 ? "partial" : "error",
		title: "导入账号备份",
		detail: `新增 ${added}，更新 ${updated}，失败 ${failed.length}`,
		suggestion: failed.length > 0 ? "失败的账号多为会话过期；在豆包网页重新登录后再导出。" : void 0
	});
	return {
		ok: true,
		added,
		updated,
		failed
	};
}
/**
* Adopt the pre-multi-account sealed session as account #1.
*
* No identity call: migration runs during plugin start-up and must not block on
* the network. The label is generic until the next sign-in or rename.
*/
function migrateLegacyAccount() {
	if (existsSync(registryPath())) return { migrated: false };
	const legacy = loadBrowserCredentials();
	if (legacy === void 0) return { migrated: false };
	const registry = emptyRegistry();
	const pairs = [...legacy.pairs.entries()];
	const merged = mergeAccount(registry, {
		header: legacy.header,
		pairs,
		label: "豆包账号 1",
		userId: null,
		nickname: null,
		source: "legacy"
	});
	registry.activeAccountId = merged.account.id;
	registry.poolIds = [merged.account.id];
	const written = writeRegistry(registry);
	if (!written.ok) return {
		migrated: false,
		error: written.error
	};
	recordActivity({
		category: "account",
		outcome: "info",
		title: "迁移本机会话",
		detail: "原来的单账号登录已转为账号列表中的第一个账号",
		accountId: merged.account.id,
		accountLabel: merged.account.label
	});
	return { migrated: true };
}
/** Install the active-account resolver used by every existing caller. */
function installAccountProvider() {
	if (!installed) {
		migrateLegacyAccount();
		installed = true;
	}
	setActiveCredentialProvider({
		read: (force) => activeAccountCredentials(force === true),
		invalidate: () => credentialCache.clear()
	});
}
//#endregion
//#region src/doubao-quota.ts
/**
* Doubao quota.
*
* Doubao does NOT expose rate-limit headers on the chat endpoint — there is no
* `x-ratelimit-*` and no `x-event-states-limit`. The authoritative source is a
* separate summary endpoint that the desktop app calls on launch.
*
* It reports `window_limit_groups[].window_limits[]`, where each entry is one
* rolling consumption window:
*
*   window_type 3 -> bonus quota     (a promotional grant from `incentive_quota_section`,
*                                     with an expiry but no start: "activity bonus quota")
*   window_type 4 -> monthly quota   (observed 2026-11-16 on 免费体验: `start_time` 0,
*                                     `end_time` ~8.75 days out — starts on first use)
*
*   window_type 1 (5-hour) and 2 (weekly) existed on older plan shapes
*   (lengths 18e6 / 604.8e6 ms verified then); current accounts no longer
*   report them and the plugin no longer models them.
*
* The window length was confirmed arithmetically from the server's own
* timestamps rather than inferred from the UI, so the mapping is pinned.
*/
/** Quota results are cached briefly so a chatty session does not hammer the API. */
const QUOTA_TTL_MS = 3e5;
/**
* Ceiling on one quota read, in ms.
*
* Short on purpose: the panel is a convenience, and a turn must not wait on it.
* Ten seconds is longer than the endpoint has ever taken and short enough that
* a black-holed connection costs one slow turn instead of a hung host.
*/
const QUOTA_REQUEST_TIMEOUT_MS = 1e4;
/**
* Parse one of the server's amount fields.
*
* They arrive as formatted strings ("2,100"), and they are the only source of a
* percentage for the plans that omit `used_percent`. Returns undefined rather
* than NaN so callers can tell "no data" from "zero".
*/
function parseAmount(value) {
	if (typeof value === "number") return Number.isFinite(value) ? value : void 0;
	if (typeof value !== "string") return void 0;
	const digits = value.replace(/[^0-9.]/g, "");
	if (digits === "") return void 0;
	const parsed = Number(digits);
	return Number.isFinite(parsed) ? parsed : void 0;
}
function mapWindowType(value) {
	if (value === 3) return "incentive";
	if (value === 4) return "monthly";
}
/**
* Convert one server window into the shape the UI consumes.
*
* Three shapes are observed:
*
* - both timestamps present: a rolling window with a real reset instant;
* - both zero: the window has not started yet (Doubao renders
*   「开始使用后计时」); the reset instant is unknown and MUST NOT be invented;
* - only `end_time`: a promotional grant with an expiry but no start.
*
* Reconstructing a missing start from the nominal window length used to make
* the card count down to a moment the server never sent — off by up to a week.
*/
function normalizeWindow(raw, label) {
	const type = raw.window_type === void 0 ? void 0 : mapWindowType(raw.window_type);
	if (!type) return void 0;
	const start = raw.start_time ?? 0;
	const end = raw.end_time ?? 0;
	const usedAmount = parseAmount(raw.used_amount);
	const totalAmount = parseAmount(raw.total_amount);
	const fromAmounts = usedAmount !== void 0 && totalAmount !== void 0 && totalAmount > 0 ? Math.min(100, Math.max(0, usedAmount / totalAmount * 100)) : void 0;
	const used = typeof raw.used_percent === "number" ? raw.used_percent : fromAmounts ?? 0;
	const base = {
		type,
		windowType: raw.window_type,
		usedPercent: used,
		remainingPercent: Math.max(0, 100 - used),
		...label === void 0 || label === "" ? {} : { label },
		...usedAmount === void 0 ? {} : { usedAmount },
		...totalAmount === void 0 ? {} : { totalAmount }
	};
	if (end <= 0) return {
		...base,
		resetsAt: 0,
		startedAt: 0,
		windowMs: 0,
		resetUnknown: true,
		startsOnUse: true
	};
	return {
		...base,
		...start <= 0 ? { startsOnUse: true } : {},
		resetsAt: end,
		startedAt: start > 0 ? start : 0,
		windowMs: start > 0 && end > start ? end - start : 0
	};
}
/**
* How long a FAILED reading is reused.
*
* The quota endpoint is consulted before every chat turn, and a failure used to
* be forgotten immediately — so an outage cost every single turn another round
* trip that was going to fail the same way, on the request's critical path. The
* window is short enough that a recovery is invisible (a turn later) and long
* enough to stop that fan-out.
*/
const QUOTA_FAILURE_TTL_MS = 3e4;
/**
* Remember a failed reading, and return it.
*
* One helper because all three failure exits (no credentials, HTTP error,
* thrown) must go through it: a failure that skips the memo is exactly the bug
* this exists to prevent.
*/
function rememberFailure(quota, generation, cache) {
	if (generation === cache.generation) {
		cache.cachedFailure = quota;
		cache.cachedFailureAt = Date.now();
	}
	return quota;
}
/**
* Only report the account as exhausted when all active quota entitlements say
* so: an exhausted promotional bonus must not block turns while the main
* window still has headroom.
*/
function evaluateQuotaExhausted(data) {
	const hasActiveGroups = (section) => Boolean(section?.window_limit_groups?.some((g) => (g.window_limits?.length ?? 0) > 0));
	const windowExhausted = data?.window_limit_section?.usage_exhausted;
	const enterpriseExhausted = data?.enterprise_window_limit_section?.usage_exhausted;
	const incentiveExhausted = data?.incentive_quota_section?.usage_exhausted;
	const activeFlags = [];
	if (typeof windowExhausted === "boolean") activeFlags.push(windowExhausted);
	if (typeof enterpriseExhausted === "boolean" && hasActiveGroups(data?.enterprise_window_limit_section)) activeFlags.push(enterpriseExhausted);
	if (typeof incentiveExhausted === "boolean" && hasActiveGroups(data?.incentive_quota_section)) activeFlags.push(incentiveExhausted);
	const fallbackFlags = [
		windowExhausted,
		enterpriseExhausted,
		incentiveExhausted
	].filter((flag) => typeof flag === "boolean");
	const flags = activeFlags.length > 0 ? activeFlags : fallbackFlags;
	return flags.length > 0 && flags.every(Boolean);
}
function combineSignals(a, b) {
	if (a === void 0) return b;
	if (b === void 0) return a;
	const anyFn = AbortSignal.any;
	return typeof anyFn === "function" ? anyFn([a, b]) : a;
}
async function fetchQuota(options = {}) {
	const now = Date.now();
	const cache = quotaCache(options.accountId ?? activeAccountId() ?? "active");
	const useCache = options.accountId !== void 0 || options.credentials === void 0;
	if (useCache && !options.force && cache.cached && now - cache.cached.fetchedAt < 3e5) return cache.cached;
	if (useCache && !options.force && cache.cachedFailure !== void 0 && now - cache.cachedFailureAt < QUOTA_FAILURE_TTL_MS) return cache.cachedFailure;
	const shareable = useCache && options.signal === void 0;
	if (shareable && cache.inFlight !== void 0) return cache.inFlight;
	const generation = cache.generation;
	const run = requestQuota(now, generation, options, cache);
	if (!shareable) return await run;
	cache.inFlight = run;
	try {
		return await run;
	} finally {
		if (cache.inFlight === run) cache.inFlight = void 0;
	}
}
/**
* The memoised reading, if one is still valid — no request, no promise, no timer.
*
* `fetchQuota()` is cheap on a cache hit but not free: it allocates a promise
* and, via the shim's `quotaGate`, a watchdog timer per call. The request path
* asks on EVERY chat turn, and the answer is almost always "here is the reading
* you cached a minute ago". This exposes that answer directly so the hot path
* can skip the machinery entirely; `undefined` means "would have to go to the
* network", which is the only case where the gate's budget is relevant.
*/
function peekQuota(now = Date.now(), accountId) {
	const cache = quotaCache(accountId ?? activeAccountId() ?? "active");
	if (cache.cached !== void 0 && now - cache.cached.fetchedAt < 3e5) return cache.cached;
	if (cache.cachedFailure !== void 0 && now - cache.cachedFailureAt < QUOTA_FAILURE_TTL_MS) return cache.cachedFailure;
}
/** One uncached read. Never throws; every exit path returns a memoised failure. */
async function requestQuota(now, generation, options, cache) {
	const credentials = options.credentials ?? loadDoubaoCredentials();
	if (!credentials.ok) return rememberFailure({
		exhausted: false,
		windows: [],
		fetchedAt: now,
		error: credentials.reason ?? "还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。"
	}, generation, cache);
	try {
		const timeoutSignal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS) : void 0;
		const signal = combineSignals(options.signal, timeoutSignal);
		const response = await fetch(buildQueryUrl(QUOTA_ENDPOINT, credentials.pairs.get("msToken")), {
			method: "POST",
			headers: buildHeaders(credentials, { "content-type": "application/json" }),
			body: JSON.stringify({ product_line: "membership" }),
			...signal === void 0 ? {} : { signal }
		});
		if (!response.ok) return rememberFailure({
			exhausted: false,
			windows: [],
			fetchedAt: now,
			error: response.status === 401 || response.status === 403 ? `HTTP ${response.status} (session rejected)` : `HTTP ${response.status}`
		}, generation, cache);
		const payload = await response.json();
		if (typeof payload.code === "number" && payload.code !== 0) {
			const msg = typeof payload.msg === "string" && payload.msg !== "" ? payload.msg : typeof payload.message === "string" ? payload.message : "";
			return rememberFailure({
				exhausted: false,
				windows: [],
				fetchedAt: now,
				error: payload.code === 710012001 ? `Doubao session rejected (710012001)${msg ? `: ${msg}` : ""}` : payload.code === 710022004 ? `Doubao risk challenge (710022004)${msg ? `: ${msg}` : ""}` : `Doubao quota error ${payload.code}${msg ? `: ${msg}` : ""}`
			}, generation, cache);
		}
		if (payload.data === void 0 || payload.data === null || typeof payload.data !== "object") return rememberFailure({
			exhausted: false,
			windows: [],
			fetchedAt: now,
			error: "Doubao quota response missing data"
		}, generation, cache);
		const sections = [payload.data.window_limit_section, payload.data.incentive_quota_section];
		const windows = [];
		for (const section of sections) for (const group of section?.window_limit_groups ?? []) for (const limit of group.window_limits ?? []) {
			const normalized = normalizeWindow(limit, group.feature_group_name);
			if (normalized) windows.push(normalized);
		}
		const quota = {
			exhausted: evaluateQuotaExhausted(payload.data),
			windows,
			fetchedAt: now
		};
		const plan = payload.data.current_subscription?.display?.short_name;
		if (plan) quota.plan = plan;
		if (payload.data.member_info?.hasActiveSubscription !== void 0) quota.planActive = payload.data.member_info.hasActiveSubscription;
		if (generation === cache.generation) {
			cache.cached = quota;
			cache.cachedFailure = void 0;
		}
		return quota;
	} catch (error) {
		const name = error?.name;
		return rememberFailure({
			exhausted: false,
			windows: [],
			fetchedAt: now,
			error: name === "TimeoutError" || name === "AbortError" ? `豆包额度接口 ${Math.round(QUOTA_REQUEST_TIMEOUT_MS / 1e3)} 秒未响应` : error.message
		}, generation, cache);
	}
}
const quotaCaches = /* @__PURE__ */ new Map();
function quotaCache(key) {
	let cache = quotaCaches.get(key);
	if (cache === void 0) {
		cache = {
			cachedFailureAt: 0,
			generation: 0
		};
		quotaCaches.set(key, cache);
	}
	return cache;
}
/** Drop one account's reading, or every account's when `accountId` is omitted. */
function invalidateQuotaCache(accountId) {
	const keys = accountId === void 0 ? [...quotaCaches.keys()] : [accountId];
	for (const key of keys) {
		const cache = quotaCaches.get(key);
		if (cache === void 0) continue;
		cache.generation += 1;
		cache.inFlight = void 0;
		cache.cached = void 0;
		cache.cachedFailure = void 0;
		cache.cachedFailureAt = 0;
		quotaCaches.delete(key);
	}
}
/** Convenience lookup for a specific window. */
/**
* The amount string for one window: `449/9,000` when the server reports raw
* amounts, otherwise the percentage. Shared by the card-adjacent CLI checks so
* the two never disagree on which of the two shapes wins.
*/
function quotaAmounts(window, separator = "/") {
	return window.usedAmount !== void 0 && window.totalAmount !== void 0 ? `${window.usedAmount}${separator}${window.totalAmount}` : `${window.usedPercent}%`;
}
/**
* The reset half of a quota line: the phrase is the same everywhere, so it is
* built once here rather than copied into each CLI.
*/
function quotaResetPhrase(window) {
	if (window.resetUnknown === true) return window.startsOnUse === true ? "starts counting on first use" : "reset time unknown";
	return `${formatDuration(millisUntilReset(window))} to reset`;
}
function findWindow(quota, type) {
	return quota.windows.find((window) => window.type === type);
}
/**
* How many credits are LEFT across every window that reports amounts.
*
* The Doubao panel leads with one 「可用额度」 figure: the package balance
* plus the activity grant. They are disjoint entitlements, so the total is
* their sum. A window that reports only a percentage contributes nothing
* rather than a guess — a made-up number next to real credits is worse than
* a partial total — and null is returned when no window reports amounts.
*/
function remainingTotal(quota) {
	let total = 0;
	let saw = false;
	for (const window of quota.windows) {
		if (window.usedAmount === void 0 || window.totalAmount === void 0) continue;
		total += Math.max(0, window.totalAmount - window.usedAmount);
		saw = true;
	}
	return saw ? total : null;
}
/**
* Milliseconds until a window resets, clamped at zero.
* Drives the countdown the user asked for.
*/
function millisUntilReset(window, now = Date.now()) {
	if (window.resetUnknown === true) return 0;
	return Math.max(0, window.resetsAt - now);
}
/** Human-readable duration, e.g. `4h 12m`. */
function formatDuration(ms) {
	const total = Math.floor(ms / 1e3);
	const days = Math.floor(total / 86400);
	const hours = Math.floor(total % 86400 / 3600);
	const minutes = Math.floor(total % 3600 / 60);
	const seconds = total % 60;
	const parts = [];
	if (days) parts.push(`${days}d`);
	if (hours) parts.push(`${hours}h`);
	if (minutes) parts.push(`${minutes}m`);
	if (!days && !hours && seconds) parts.push(`${seconds}s`);
	return parts.join(" ") || "0s";
}
//#endregion
//#region src/doubao-discovery.ts
/**
* Discover the model list from the Doubao client's own cache.
*
* WHY THIS EXISTS. The catalog used to be a hardcoded list, so every time
* Doubao shipped a model the plugin went stale until it was updated by hand.
* The desktop app already receives that list from the server and persists it in
* its IndexedDB (`menuConfV2`), so the honest source of truth is right there on
* disk — read it instead of guessing.
*
* WHERE THE LIST COMES FROM, in priority order:
*
*   1. `Default/Preferences` -> `saman.local_storage_for_web['frontend-request-cache']`
*      -> `_DesktopActionBarBriefListRequestCacheDataV1.data.modeSelectData`
*      -> `menuConfV2.model_list.item_list[]`. Plain JSON, rewritten every time
*      the app refreshes its menu. This is the PRIMARY source.
*   2. The launcher / chat IndexedDB stores below, for installs whose
*      Preferences has not been written yet. Older and usually stale, so it
*      only fills gaps the Preferences list does not cover.
*
* WHAT THE INDEXEDDB CACHE CONTAINS. Values are V8 structured clones, not JSON:
*
*   string = tag + LEB128 length + payload
*     0x22  Latin-1 payload, length is the byte count
*     0x63  UTF-16LE payload, length is the BYTE count (measured: treating it as
*           a character count reads exactly twice too far and the name swallows
*           the following field's bytes)
*
* So parsing means reading the varint and slicing — skipping "control bytes and
* hoping" produces zero hits, which is what the first two attempts did.
*
* VALIDATION. A discovered entry is only trusted when it looks like a model:
* a short key matching `[\w-]+` and a name containing CJK or letters. Anything
* else is dropped, and if nothing survives, {@link discoverModels} returns
* undefined so the caller falls back to the static catalog. A malformed cache
* must never empty the user's model picker.
*
* @module dsh-connect-doubao-diy/discovery
*/
/** How long a discovery result is reused before re-reading the cache. */
const DISCOVERY_TTL_MS = 6e5;
/**
* Ceiling on one catalog read, in ms.
*
* The catalog sits on the path of a model-picker open and of every adapter
* rebuild, so a black-holed endpoint would freeze the picker rather than
* degrade it. The whole function already falls back to cached/static models on
* any failure; a timeout just makes that fallback arrive in 15s instead of
* whenever the socket gives up.
*/
const DISCOVERY_REQUEST_TIMEOUT_MS = 15e3;
/**
* Names produced by the client for models that only exist inside 「工作任务」.
*
* The app prefixes them itself (「工作任务 Pro」, 「工作任务 Auto」), which is a
* gift: the mode a model belongs to is legible straight out of the cache.
*
* The prefix no longer means "hidden": these entries remain visible in the catalog.
* Their separate local-command runtime is bridged onto the DSH tools the request
* declared, so DSH performs the real work; unmappable operations fail explicitly
* instead of being reported as complete.
* Only entries listed in `DOUBAO_UNAVAILABLE_MODELS` are withheld.
*/
const TASK_MODE_PREFIX = "工作任务";
/**
* IndexedDB stores that may hold the app's server-pushed config.
*
* `launcher` is the historical source and stops being written once the app has
* completed a few launches (measured: its last write was 2026-09-17 while the
* menu already listed a dozen models). `chat` is the store the running window
* keeps current. Both are scanned and merged per key, so listing both can only
* ever add models, never change an existing one.
*/
/**
* Largest LevelDB segment worth reading.
*
* The menu cache lives in a few hundred kilobytes; a multi-megabyte segment is
* either someone else's database in the same folder or a compaction artefact,
* and reading it synchronously costs the host more than the models it yields.
*/
const MAX_CACHE_FILE_BYTES = 25165824;
const CACHE_DB_DIRS = ["chrome_doubao-chat_0.indexeddb.leveldb", "chrome_doubao-launcher_0.indexeddb.leveldb"];
/** Read a LEB128 varint. Returns [value, nextOffset] or undefined. */
function readVarint(buf, at) {
	let result = 0;
	let pos = at;
	let bytes = 0;
	for (;;) {
		if (pos >= buf.length) return void 0;
		const byte = buf[pos];
		if (byte === void 0) return void 0;
		result |= (byte & 127) << 7 * bytes;
		pos += 1;
		bytes += 1;
		if ((byte & 128) === 0) break;
		if (bytes > 4) return void 0;
	}
	return [result >>> 0, pos];
}
/** Read a structured-clone string at `at`. Returns [value, nextOffset]. */
function readV8String(buf, at) {
	const tag = buf[at];
	const sized = readVarint(buf, at + 1);
	if (sized === void 0) return void 0;
	const [length, dataAt] = sized;
	const end = dataAt + length;
	if (length <= 0 || end > buf.length) return void 0;
	if (tag === 34) return [buf.subarray(dataAt, end).toString("latin1"), end];
	if (tag === 99) return [buf.subarray(dataAt, end).toString("utf16le"), end];
}
/** Find the `name` property following `from` and decode its value. */
function readNameAfter(buf, from, to) {
	for (let i = from; i < to - 6; i++) {
		if (buf[i] !== 34) continue;
		const sized = readVarint(buf, i + 1);
		if (sized === void 0) continue;
		const [length, dataAt] = sized;
		if (length !== 4 || dataAt + 4 > buf.length) continue;
		if (buf.subarray(dataAt, dataAt + 4).toString("latin1") !== "name") continue;
		const value = readV8String(buf, dataAt + 4);
		if (value === void 0) return void 0;
		const [name, next] = value;
		if (next > to) return void 0;
		return name;
	}
}
/**
* A Doubao `model_item_key`: `0`/`3`/`5`/`9`, `seed-lite-7b`, or a third-party
* slug such as `person-kimi-k3-1-pro-highspeed-261111` (37 characters).
*
* The bound used to be 24, which silently dropped every `person-*` model Doubao
* added later: the picker kept showing five legacy entries while the client
* already listed twelve. Keys are validated for SHAPE, not for length — the
* server is the only authority on which keys exist.
*/
function looksLikeModelKey(value) {
	return /^[\w.-]{1,64}$/.test(value);
}
function looksLikeModelName(value) {
	if (value.length < 2 || value.length > 40) return false;
	if (!/[\u4e00-\u9fa5A-Za-z]/.test(value)) return false;
	return !/^[a-z_]+$/.test(value) && !value.includes("http");
}
/**
* Parse one LevelDB value buffer for (key, name) pairs.
*
* Exported so the encoding can be unit-tested with synthetic bytes: the real
* cache belongs to another app and moves whenever it updates, and a parser that
* can only be exercised against it cannot be trusted to keep working.
*/
function parseCacheBuffer(buf) {
	const out = /* @__PURE__ */ new Map();
	const KEY = Buffer.from("model_item_key");
	let at = -1;
	while ((at = buf.indexOf(KEY, at + 1)) !== -1) {
		const keyRead = readV8String(buf, at + KEY.length);
		if (keyRead === void 0) continue;
		const [key, afterKey] = keyRead;
		if (!looksLikeModelKey(key)) continue;
		const name = readNameAfter(buf, afterKey, Math.min(buf.length, afterKey + 220));
		if (name === void 0 || !looksLikeModelName(name)) continue;
		if (!out.has(key)) out.set(key, {
			key,
			name,
			taskOnly: name.startsWith(TASK_MODE_PREFIX)
		});
	}
	return [...out.values()];
}
/** Scan one LevelDB directory for (key, name) pairs. */
function scanDir(dir) {
	const found = /* @__PURE__ */ new Map();
	let files;
	try {
		files = readdirSync(dir);
	} catch {
		return found;
	}
	for (const file of files) {
		if (!/\.(log|ldb)$/.test(file)) continue;
		let size = 0;
		try {
			size = statSync(join(dir, file)).size;
		} catch {
			continue;
		}
		if (size === 0 || size > MAX_CACHE_FILE_BYTES) continue;
		let buf;
		try {
			buf = readFileSync(join(dir, file));
		} catch {
			continue;
		}
		for (const entry of parseCacheBuffer(buf)) if (!found.has(entry.key)) found.set(entry.key, entry);
	}
	return found;
}
function candidateProfileDirs() {
	const dirs = [];
	const seen = /* @__PURE__ */ new Set();
	const add = (dir) => {
		if (dir === void 0 || dir === "") return;
		const key = dir.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		dirs.push(dir);
	};
	add(currentProfileOverride());
	for (const profile of listDoubaoProfiles()) add(profile.dir);
	if (dirs.length === 0) add(findDoubaoUserDataDir());
	return dirs;
}
/** Locate the launcher cache directory inside the Doubao profiles. */
function discoveryCacheDirs() {
	const dirs = [];
	const seen = /* @__PURE__ */ new Set();
	for (const userData of candidateProfileDirs()) for (const dbDir of CACHE_DB_DIRS) {
		const full = join(userData, "Default", "IndexedDB", dbDir);
		const key = full.toLowerCase();
		if (!seen.has(key) && existsSync(full)) {
			seen.add(key);
			dirs.push(full);
		}
	}
	return dirs;
}
/**
* The model menu as the app last persisted it in its own Preferences file.
*
* This is the source that stays current: the IndexedDB stores are written by
* whichever app window happens to be running and go stale, while Preferences is
* rewritten every time the menu is refreshed. Shape, verbatim:
*
*   { saman: { local_storage_for_web: { 'frontend-request-cache': '<json>' } } }
*     -> { _DesktopActionBarBriefListRequestCacheDataV1: { data: { modeSelectData:
*          { menuConfV2: { model_list: { item_list: [ { model_item_key, name, … } ] } } } } } }
*
* Never throws: a missing/partial/rewritten Preferences just yields no entries
* and the IndexedDB path (then the static catalog) takes over.
*/
/**
* The menu tag as a rate, or undefined when there is none.
*
* Two shapes arrive in the same field: a plain multiplier ("0.65x", "1.44x") and
* a campaign label that CONTAINS one ("限时优惠 0.01x"). Both are shown verbatim;
* `kind` only decides how the card styles it, never what it claims.
*/
function rateOf(tagList) {
	if (!Array.isArray(tagList)) return void 0;
	for (const tag of tagList) {
		const text = typeof tag?.text === "string" ? tag.text.trim() : "";
		if (text === "") continue;
		return {
			text,
			kind: /^[\d.]+x$/i.test(text) ? "ratio" : "promo"
		};
	}
}
/**
* A model's own thinking levels, or undefined when the menu declares none.
*
* `option_list` is the client's per-model ladder and it is NOT uniform: GLM ships
* 低/高/最高 (3/5/7) while 2.1 Lite ships 低/中/高 (3/4/5). Reading it here is what
* stops the picker from offering a level that model has no answer for.
*/
function reasoningOptionsOf(config) {
	const options = config?.option_list;
	if (!Array.isArray(options)) return void 0;
	const out = [];
	for (const option of options) {
		const level = typeof option?.level === "number" ? option.level : void 0;
		const name = typeof option?.name === "string" ? option.name : void 0;
		if (level === void 0 || name === void 0 || name === "") continue;
		if (out.some((known) => known.level === level)) continue;
		out.push({
			level,
			name
		});
	}
	return out.length === 0 ? void 0 : out;
}
/** Parse `item_list` entries shared by both Desktop Preferences cache and HTTP `brief_list`. */
function parseMenuItems(items) {
	if (!Array.isArray(items)) return [];
	const out = [];
	for (const item of items) {
		const key = typeof item?.model_item_key === "string" ? item.model_item_key : void 0;
		const name = typeof item?.name === "string" ? item.name : void 0;
		if (key === void 0 || name === void 0) continue;
		if (!looksLikeModelKey(key) || !looksLikeModelName(name)) continue;
		if (out.some((known) => known.key === key)) continue;
		const mode = typeof item.default_mode === "string" ? item.default_mode : void 0;
		const rate = rateOf(item.tag_list);
		const reasoningOptions = reasoningOptionsOf(item.reasoning_effort_config);
		out.push({
			key,
			name,
			taskOnly: name.startsWith("工作任务") || mode === "3",
			...mode === void 0 ? {} : { mode },
			...rate === void 0 ? {} : { rate },
			...reasoningOptions === void 0 ? {} : { reasoningOptions }
		});
	}
	return out;
}
/** Parse Doubao's `POST /alice/slot/action_bar_v3/brief_list` JSON response. */
/**
* Last good HTTP menu, kept on disk.
*
* The HTTP refresh costs one authenticated round-trip (measured 0.9–3 s on this
* machine) and it ran on every cold start — DSH restart, probe, doctor — even
* though the menu changes at most a few times a day. Persisting it makes a cold
* `liveModels()` answer the real 19-model list instead of the static 6, with no
* network at all; a forced refresh still bypasses it.
*
* Only ids, names and display metadata are stored: no cookie, no token.
*/
const HTTP_CACHE_FILENAME = "doubao-models-http.json";
function httpCachePath() {
	return join(homeDir(), ".dsh", HTTP_CACHE_FILENAME);
}
/** Expired entries remain routing hints, never a reason to skip refresh. */
function readLastMenu(now) {
	try {
		const raw = JSON.parse(readFileSync(httpCachePath(), "utf8"));
		if (typeof raw.fetchedAt !== "number" || !Number.isFinite(raw.fetchedAt)) return void 0;
		if (raw.fetchedAt - now > 6e4) return void 0;
		if (!Array.isArray(raw.entries)) return void 0;
		const entries = [];
		for (const item of raw.entries) {
			if (typeof item?.key !== "string" || typeof item?.name !== "string") continue;
			if (!/^[\w-]+$/.test(item.key) || item.name.trim() === "") continue;
			entries.push({
				key: item.key,
				name: item.name,
				taskOnly: item.taskOnly === true,
				...typeof item.mode === "string" ? { mode: item.mode } : {},
				...item.rate !== void 0 && typeof item.rate.text === "string" ? { rate: {
					text: item.rate.text,
					kind: item.rate.kind === "promo" ? "promo" : "ratio"
				} } : {},
				...Array.isArray(item.reasoningOptions) ? { reasoningOptions: item.reasoningOptions.filter((option) => typeof option?.level === "number" && typeof option?.name === "string").map((option) => ({
					level: option.level,
					name: option.name
				})) } : {}
			});
		}
		return entries.length > 0 ? {
			entries,
			fetchedAt: raw.fetchedAt
		} : void 0;
	} catch {
		return;
	}
}
/** Best-effort write: a read-only home must never break model discovery. */
function writeHttpCache(entries, now = Date.now()) {
	if (entries.length === 0) return;
	try {
		mkdirSync(dirname(httpCachePath()), { recursive: true });
		writeFileSync(httpCachePath(), JSON.stringify({
			fetchedAt: now,
			entries
		}), { mode: 384 });
	} catch {}
}
function parseBriefListResponse(payload) {
	const entries = payload?.data?.entry_list;
	if (!Array.isArray(entries)) return [];
	const out = [];
	const seen = /* @__PURE__ */ new Set();
	const ordered = [...entries.filter((entry) => entry?.action_bar_key === "coco_deep_thinking"), ...entries.filter((entry) => entry?.action_bar_key !== "coco_deep_thinking")];
	for (const entry of ordered) {
		const items = entry?.active_switch_conf?.menu_conf_v2?.model_list?.item_list ?? entry?.active_switch_conf?.menu_conf?.item_list;
		for (const parsed of parseMenuItems(items)) if (!seen.has(parsed.key)) {
			seen.add(parsed.key);
			out.push(parsed);
		}
	}
	return out;
}
function readPreferencesFromDir(userData) {
	let raw;
	try {
		raw = readFileSync(join(userData, "Default", "Preferences"), "utf8");
	} catch {
		return [];
	}
	let cache;
	try {
		const bucket = JSON.parse(raw).saman?.local_storage_for_web?.["frontend-request-cache"];
		if (typeof bucket !== "string") return [];
		cache = JSON.parse(bucket);
	} catch {
		return [];
	}
	const root = cache;
	if (root === null || typeof root !== "object") return [];
	const out = [];
	const seen = /* @__PURE__ */ new Set();
	for (const cacheKey of Object.keys(root).filter((key) => key.includes("BriefListRequestCache"))) {
		const entry = root[cacheKey];
		const items = entry?.data?.modeSelectData?.menuConfV2?.model_list?.item_list ?? entry?.data?.modeSelectData?.menuConf?.item_list;
		for (const parsed of parseMenuItems(items)) if (!seen.has(parsed.key)) {
			seen.add(parsed.key);
			out.push(parsed);
		}
	}
	return out;
}
function readPreferencesEntries() {
	for (const dir of candidateProfileDirs()) {
		const entries = readPreferencesFromDir(dir);
		if (entries.length > 0) return entries;
	}
	return [];
}
/**
* All (key, name) pairs the client currently knows, task-only ones included.
*
* Exported for the diagnostics path — it is the raw view, useful when a model
* shows up in the app but not in DSH and the question is "did we not see it, or
* did we see it and classify it away".
*/
function discoverAllCachedModels() {
	const merged = /* @__PURE__ */ new Map();
	for (const entry of httpEntries ?? []) if (!merged.has(entry.key)) merged.set(entry.key, entry);
	for (const entry of readPreferencesEntries()) if (!merged.has(entry.key)) merged.set(entry.key, entry);
	for (const dir of discoveryCacheDirs()) for (const [key, entry] of scanDir(dir)) if (!merged.has(key)) merged.set(key, entry);
	return [...merged.values()];
}
/**
* The models DSH may offer: everything the client lists that is NOT task-only,
* plus the image-generation alias.
*
* Returns undefined when the cache yielded nothing usable, so the caller keeps
* the static catalog. Names are taken verbatim from the client, which is the
* whole point: when Doubao renames or adds a chat model, it shows up here
* without a plugin release.
*/
function discoverModels(now = Date.now()) {
	if (httpEntries === void 0) loadPersistedMenu(now);
	const all = discoverAllCachedModels();
	const unavailableIds = new Set(DOUBAO_UNAVAILABLE_MODELS.map((m) => m.id));
	const usable = all.filter((entry) => !unavailableIds.has(entry.key) && entry.key !== "image-gen");
	discoveredTaskIds.clear();
	if (usable.length === 0) return void 0;
	const seenKeys = new Set(usable.map((e) => e.key));
	const models = usable.sort((a, b) => {
		const an = Number(a.key), bn = Number(b.key);
		const aNum = Number.isFinite(an), bNum = Number.isFinite(bn);
		if (aNum && bNum) return an - bn;
		if (aNum) return -1;
		if (bNum) return 1;
		return a.key.localeCompare(b.key);
	}).map((entry) => {
		const staticMatch = DOUBAO_MODELS.find((m) => m.id === entry.key);
		const taskMode = entry.mode === "1" ? false : entry.mode === "3" || entry.taskOnly || isTaskModel(entry.key);
		if (taskMode) discoveredTaskIds.add(entry.key);
		const badge = staticMatch?.badge ?? (taskMode ? "工作任务" : void 0);
		return {
			id: entry.key,
			name: staticMatch?.name ?? entry.name,
			...badge !== void 0 ? { badge } : {},
			reasoning: supportsReasoning(entry.key),
			...taskMode ? { taskMode: true } : {},
			...entry.rate !== void 0 ? { rate: entry.rate } : {},
			...entry.reasoningOptions !== void 0 ? { reasoningOptions: entry.reasoningOptions } : {}
		};
	});
	for (const staticModel of DOUBAO_MODELS) {
		if (staticModel.id === "image-gen") continue;
		if (!seenKeys.has(staticModel.id)) models.push({ ...staticModel });
	}
	models.push({
		id: DOUBAO_IMAGE_MODEL_ID,
		name: DOUBAO_IMAGE_MODEL_NAME,
		reasoning: true
	});
	return models;
}
/** Fallback used whenever discovery is unavailable. */
function staticModels() {
	return [...DOUBAO_MODELS];
}
const discoveredTaskIds = /* @__PURE__ */ new Set();
let memo;
let httpEntries;
let httpFetchedAt = 0;
let inFlightRefresh;
function loadPersistedMenu(now) {
	const cached = readLastMenu(now);
	if (cached === void 0) return false;
	const fresh = now - cached.fetchedAt < DISCOVERY_TTL_MS;
	httpEntries = fresh ? cached.entries : cached.entries.map(({ key, name, taskOnly, mode }) => ({
		key,
		name,
		taskOnly,
		...mode === void 0 ? {} : { mode }
	}));
	httpFetchedAt = cached.fetchedAt;
	memo = void 0;
	return fresh;
}
/**
* The catalog to use right now: discovered models when the cache yields them,
* otherwise the static list, re-read at most once per {@link DISCOVERY_TTL_MS}.
*
* Every consumer (picker, adapter, card) goes through this one function so the
* three views can never disagree about which models exist.
*/
function liveModels(now = Date.now()) {
	if (memo !== void 0 && now - memo.at < 6e5) return memo.models;
	const models = discoverModels(now) ?? staticModels();
	memo = {
		at: now,
		models
	};
	return models;
}
/**
* The catalog this process already resolved, WITHOUT re-reading anything.
*
* For callers on a request's critical path (the shim's per-request model lookup)
* where a 10-minute expiry must not turn into synchronous disk work: a stale
* answer is correct for the questions asked there, and the next refresh — from
* the picker, the card, or the periodic `registerModelDiscovery` callback —
* brings the current one. `undefined` means "never resolved yet".
*/
function peekModels() {
	return memo?.models;
}
/**
* Whether a model id was filed under 工作任务 by the last menu discovery.
*
* Deliberately independent of `memo`: the shim asks on the request path even
* when no snapshot is resolved yet, and losing this flag would route a task
* model through the ordinary-chat shape (wrong `conversation_mode`, no 256k
* limit) instead of failing visibly.
*/
function isDiscoveredTaskModel(id) {
	return discoveredTaskIds.has(id);
}
/** Undefined means no official mode is known, not ordinary chat. */
function menuMode(id) {
	if (!id) return void 0;
	if (httpEntries === void 0) loadPersistedMenu(Date.now());
	const entry = httpEntries?.find((candidate) => candidate.key === id);
	if (entry?.mode === "1") return false;
	if (entry?.mode === "3" || entry?.taskOnly) return true;
}
/**
* Refresh the model catalog over HTTP from Doubao's `brief_list` endpoint.
*
* Pure browser-login installs have no desktop `Preferences` cache at all, so
* without this HTTP step they stay stuck on the 6-model static fallback.
* Errors fall back quietly to cached / static models and never throw.
*/
async function refreshDiscovery(options = {}) {
	const now = options.now ?? Date.now();
	const force = options.force === true;
	if (!force && httpEntries !== void 0 && now - httpFetchedAt < 6e5) return liveModels(now);
	if (inFlightRefresh !== void 0 && (inFlightRefresh.force || !force)) return inFlightRefresh.promise;
	if (!force && httpEntries === void 0 && loadPersistedMenu(now)) return liveModels(now);
	const promise = Promise.resolve().then(async () => {
		try {
			const credentials = loadDoubaoCredentials();
			if (credentials.ok) {
				const response = await fetch(buildQueryUrl(ACTION_BAR_BRIEF_LIST_ENDPOINT, credentials.pairs.get("msToken")), {
					method: "POST",
					headers: buildHeaders(credentials, { "content-type": "application/json" }),
					body: JSON.stringify({
						language_code: "zh",
						bot_id: DEFAULT_BOT_ID
					}),
					signal: AbortSignal.timeout(DISCOVERY_REQUEST_TIMEOUT_MS)
				});
				if (response.ok) {
					const entries = parseBriefListResponse(await response.json());
					if (entries.length > 0 && inFlightRefresh?.promise === promise) {
						httpEntries = entries;
						httpFetchedAt = options.now ?? Date.now();
						writeHttpCache(entries, httpFetchedAt);
						memo = void 0;
					}
				}
			}
		} catch {}
		if (inFlightRefresh?.promise !== promise) return inFlightRefresh?.promise ?? memo?.models ?? staticModels();
		if (force) memo = void 0;
		return liveModels(options.now ?? Date.now());
	});
	inFlightRefresh = {
		force,
		promise
	};
	try {
		return await promise;
	} finally {
		if (inFlightRefresh?.promise === promise) inFlightRefresh = void 0;
	}
}
/** Forget the in-process discovery state and discard any outstanding result. */
function invalidateDiscovery() {
	inFlightRefresh = void 0;
	memo = void 0;
	httpEntries = void 0;
	httpFetchedAt = 0;
	discoveredTaskIds.clear();
}
//#endregion
//#region src/doubao-config.ts
/**
* Persisted settings for the Doubao plugin.
*
* ONE field on purpose. Doubao takes no credentials, no region, no pool and no
* multipliers — the only thing a user can meaningfully configure is which catalog
* entries appear in DSH's model picker.
*
* IMPORTANT: the schema lives in its own module so the browser half can mirror
* the field name without importing anything Node-side. The Loader reads `Config`
* from the plugin entry, which re-exports this.
*
* @module dsh-connect-doubao-diy/config
*/
/** The single settings field. Mirrored by the card as `enabledModelIds`. */
const ENABLED_MODEL_IDS_FIELD = "enabledModelIds";
/** The settings field holding the tool-emulation switch. */
const TOOL_EMULATION_FIELD = "toolEmulation";
/** The settings field holding a manually chosen profile directory. */
const PROFILE_DIR_FIELD = "profileDir";
/** The settings field holding the daily check-in scheduler switch. */
const AUTO_CHECKIN_FIELD = "autoCheckin";
/** The settings field holding the target project id. */
const PROJECT_ID_FIELD = "projectId";
/** The settings field holding the target project NAME (id resolved at runtime). */
const PROJECT_NAME_FIELD = "projectName";
/** The settings field holding the fixed loopback port (0 = ephemeral). */
const IMAGEGEN_PORT_FIELD = "imagegenPort";
/** The settings field holding the images-endpoint bearer token. */
const IMAGEGEN_TOKEN_FIELD = "imagegenToken";
/** Port bounds this plugin will honour; below 1024 is privileged and refused. */
const IMAGEGEN_PORT_MIN = 1024;
const IMAGEGEN_PORT_MAX = 65535;
/**
* The port the shim should try first, or `undefined` for "ephemeral".
*
* `DSH_DOUBAO_IMAGEGEN_PORT` is an equal source so a probe or script can point
* an image client at a known port without touching the settings file. A value
* outside the port range is read as "not configured" rather than guessed at.
*/
function imagegenPortOf(config) {
	const candidates = [config?.imagegenPort, process.env.DSH_DOUBAO_IMAGEGEN_PORT];
	for (const candidate of candidates) {
		const value = typeof candidate === "number" ? candidate : typeof candidate === "string" && candidate.trim() !== "" ? Number(candidate) : void 0;
		if (value === void 0 || !Number.isInteger(value)) continue;
		if (value === 0) return void 0;
		if (value >= IMAGEGEN_PORT_MIN && value <= IMAGEGEN_PORT_MAX) return value;
	}
}
/** The images-endpoint token, or `undefined` when the endpoint is disabled. */
function imagegenTokenOf(config) {
	const fromConfig = config?.imagegenToken;
	const value = typeof fromConfig === "string" && fromConfig.trim() !== "" ? fromConfig.trim() : process.env.DSH_DOUBAO_IMAGEGEN_TOKEN?.trim() ?? "";
	return value === "" ? void 0 : value;
}
/** Read the target project id, falling back to `DSH_DOUBAO_PROJECT_ID`. */
function projectIdOf(config) {
	const fromConfig = config?.projectId;
	const value = typeof fromConfig === "string" && fromConfig.trim() !== "" ? fromConfig.trim() : process.env.DSH_DOUBAO_PROJECT_ID?.trim() ?? "";
	return /^\d{10,20}$/.test(value) ? value : void 0;
}
/** Read the target project name, falling back to `DSH_DOUBAO_PROJECT_NAME`. */
function projectNameOf(config) {
	const fromConfig = config?.projectName;
	const value = typeof fromConfig === "string" && fromConfig.trim() !== "" ? fromConfig.trim() : process.env.DSH_DOUBAO_PROJECT_NAME?.trim() ?? "";
	return value === "" ? void 0 : value;
}
/** Read the check-in switch out of an arbitrary config snapshot; default OFF. */
function autoCheckinOf(config) {
	return config?.autoCheckin === true;
}
/** Read the chosen profile directory, or `undefined` when it is not set. */
function profileDirOf(config) {
	const value = config?.profileDir;
	return typeof value === "string" && value.trim() !== "" ? value : void 0;
}
/** Read the switch out of an arbitrary config snapshot; default true. */
function toolEmulationOf(config) {
	return config?.toolEmulation !== false;
}
/** Whether the user has ever saved a selection (i.e. the field is not the default). */
function isConfigured(config) {
	return enabledIdsOf(config) !== void 0;
}
/**
* The settings SCHEMA the Loader reads.
*
* It MUST be a real schemastery schema: Cordis calls `.validate()` on it while
* resolving the entry's config, so a plain object literal throws
* `TypeError: Cannot read properties of undefined (reading 'validate')` and the
* Loader reports `1 entry did not activate` — the plugin then contributes
* nothing at all (no provider, no routes), with only that one warning to show
* for it. Verified against a real DSH 0.2.0-rc.2 host (M5-B).
*
* schemastery is a peer dependency resolved from the Harness at runtime and is
* never bundled (see tsdown.config.ts).
*/
/**
* Mark one schema field as volatile.
*
* This is what makes the field WRITABLE from a settings form at all. The host
* only surfaces volatile fields (`Forms expose only volatile fields from
* active, uniquely addressed profile entries`), and its write gate rejects
* everything else:
*
*   Plugin entry "<id>" has no volatile fields
*
* — which is exactly why `settings.describe()` listed 33 namespaces and this
* plugin's was the one missing: the namespace is derived from the marker, not
* from the Loader entry. The comparison plugin states the failure verbatim:
* "the scope's `set()` still resolves — so the card would look like it saved
* and silently revert", which is precisely the symptom that started this hunt.
*
* `volatile()` ships in schemastery 3.18.3+ and the peer range requires
* >=3.18.4, so the function probe is a safety net rather than the normal path;
* it degrades to the bare schema on an older resolution instead of throwing.
*/
function asVolatile(schema) {
	const candidate = schema;
	return typeof candidate.volatile === "function" ? candidate.volatile() : schema;
}
const Config = z.object({
	enabledModelIds: asVolatile(z.array(z.string()).default([])).description("Catalog ids enabled in the DSH model picker. Doubao routes upstream by content, so this selects which entries are offered, never which model answers. Empty means \"not yet configured\" and serves the whole catalog."),
	toolEmulation: asVolatile(z.boolean().default(true)).description("使用提示词模拟工具调用（OpenAI tools → doubao-tool 围栏 → tool_calls），让豆包及客户端接入的第三方模型能驱动 Harness 的本地工具。默认开启。"),
	autoCheckin: asVolatile(z.boolean().default(false)).description("每天自动领取豆包「每日签到」额度（+200）：按北京时间日界，每天最多一次；失败会在下一轮重试。默认关闭。"),
	profileDir: asVolatile(z.string().default("")).description("豆包客户端 User Data 目录。留空表示自动探测（%LOCALAPPDATA%、%APPDATA%、运行中客户端的 --user-data-dir、全盘扫描）。只有当豆包把数据放在自动探测找不到的位置时才需要填。"),
	projectId: asVolatile(z.string().default("")).description("豆包「项目」id（纯数字）。填写后，插件创建的新会话会直接建在该项目内；留空则不启用。也可用环境变量 DSH_DOUBAO_PROJECT_ID 指定。"),
	projectName: asVolatile(z.string().default("")).description("豆包「项目」名称（如 dsh-connect-doubao-diy）。只填名字时，插件会在账号里按名字查找，找不到就新建，然后把新会话直接建进去；projectId 同时存在时以 id 为准。"),
	imagegenPort: asVolatile(z.number().default(0)).description("把本插件的 OpenAI 兼容端点固定在这个 127.0.0.1 端口（1024–65535），让 dsh-image-gen 等外部生图客户端能在自己的设置里写死地址。默认 0 = 随机端口，只有本进程内的 pi-ai 用得上。端口被占用会自动顺延下一个空闲端口，不会因此启动失败。"),
	imagegenToken: asVolatile(z.string().default("")).description("开启 POST /v1/images/generations（文生图，豆包「生图」Seedream）并规定调用方必须带的 Bearer（任意非空字符串）。留空 = 该端点完全不开启。这个 token 不会发给豆包（豆包只认桌面客户端的 cookie），它的作用是拦住网络上的页面调用本机这个会消耗你豆包积分的接口。也可用环境变量 DSH_DOUBAO_IMAGEGEN_TOKEN 指定。")
});
/**
* The ticked ids, or `undefined` when the field is ABSENT.
*
* The absent case is what `enabledModelsOf` keys off to mean "never
* configured"; a present-but-empty array is a real (empty) selection.
*/
function enabledIdsOf(config) {
	const value = config?.enabledModelIds;
	if (!Array.isArray(value)) return void 0;
	return value.filter((entry) => typeof entry === "string");
}
/**
* The ids the adapter should filter by, or `undefined` for "serve everything".
*
* Normalises the schemastery default (`[]`, meaning not-yet-configured) into
* the `undefined` that `enabledModelsOf` reads as "serve the whole catalog".
* Without this the default would read as a user who ticked nothing, and a
* first-run install would show an empty model picker.
*/
function effectiveIds(config) {
	return enabledIdsOf(config);
}
//#endregion
//#region src/doubao-store.ts
/**
* The plugin's OWN settings file.
*
* Why this exists instead of the host settings service.
*
* The Loader hands `apply` a config object and the host can write it back with
* `settings.mutate`, but on DSH 0.2.1 that whole path is closed to THIS plugin
* for a reason we could not fix from the outside: the plugin's fiber never
* reaches ACTIVE (it sits at state 1 = LOADING, next to `hmr`, `credentials` and
* `skill-mcp-manager`), so `entry.fiber.runtime.Config` is never populated.
* `ConfigEditor.entries()` keeps the row, `describe()` filters it out, and
* `mutate()` fails with
*
*   No configurable plugin entry "dsh-connect-doubao-diy"
*
* which the card surfaced as `保存失败：namespace … missing from describe()`.
* The observable consequence is that EVERY settings write for this plugin has
* always been dropped — including the ones a user made by hand — so the switch
* could never persist, whatever the schema said.
*
* Rather than fight a lifecycle we do not control, the two switches live in a
* file this plugin owns. That is strictly more reliable than the host path:
* the write is synchronous, atomic (write-temp-then-rename), and the read does
* not depend on any host service being up.
*
* Precedence: the file WINS over the config the Loader passes in, because the
* file is the only place a write can land. A host config that disagrees is
* ignored on purpose — trusting it would resurrect the silent-revert bug.
*
* @module dsh-connect-doubao-diy/store
*/
/** Absolute path of the settings file. Mirrors where the credential cache lives. */
function settingsFilePath() {
	return join(homeDir(), ".dsh", "dsh-connect-doubao.settings.json");
}
/** The subset of a config blob this plugin can persist. */
function normalise(raw) {
	const out = {};
	const ids = enabledIdsOf(raw);
	if (ids !== void 0) out.enabledModelIds = ids;
	const tools = raw?.toolEmulation;
	if (typeof tools === "boolean") out.toolEmulation = tools;
	const profile = raw?.profileDir;
	if (typeof profile === "string") out.profileDir = profile;
	const auto = raw?.autoCheckin;
	if (typeof auto === "boolean") out.autoCheckin = auto;
	const project = raw?.projectId;
	if (typeof project === "string") out.projectId = project;
	const projectName = raw?.projectName;
	if (typeof projectName === "string") out.projectName = projectName;
	const port = raw?.imagegenPort;
	if (typeof port === "number") out.imagegenPort = port;
	const token = raw?.imagegenToken;
	if (typeof token === "string") out.imagegenToken = token;
	return out;
}
/**
* Read the persisted settings, or `{}` when the file is missing or unusable.
*
* Never throws: a corrupt file must not stop the provider from registering, and
* the caller treats "no file" and "bad file" identically — fall back to what
* the Loader supplied.
*/
function readStoredSettings(path = settingsFilePath()) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return {};
	}
	try {
		return normalise(JSON.parse(text));
	} catch {
		return {};
	}
}
/**
* Merge persisted settings over the Loader-supplied config.
*
* Only recognised keys are carried, so a hand-edited file cannot inject an
* unknown field into the live config object.
*
* This is the ONE place that folds the schema's `[]` placeholder into
* `undefined`, because it is the only place that can still tell the two apart.
* `Config` declares `z.array(z.string()).default([])`, so the Host always hands
* `apply` an empty array for a user who never saved — indistinguishable from a
* user who saved an empty list unless the file is consulted. A value coming
* from the FILE is therefore kept verbatim (`[]` stays `[]` = "ticked none"),
* while an empty value coming from the config fallback becomes `undefined`
* (= "not yet configured" → serve the whole catalog).
*/
function withStoredSettings(config, path = settingsFilePath()) {
	const fromConfig = enabledIdsOf(config);
	const base = {
		enabledModelIds: fromConfig === void 0 || fromConfig.length === 0 ? void 0 : fromConfig,
		toolEmulation: config?.toolEmulation !== false,
		profileDir: profileDirOf(config) ?? "",
		autoCheckin: config?.autoCheckin === true,
		projectId: typeof config?.projectId === "string" ? config.projectId.trim() : "",
		projectName: typeof config?.projectName === "string" ? config.projectName.trim() : "",
		imagegenPort: 0,
		imagegenToken: ""
	};
	const stored = readStoredSettings(path);
	return {
		enabledModelIds: stored.enabledModelIds ?? base.enabledModelIds,
		toolEmulation: stored.toolEmulation ?? base.toolEmulation,
		profileDir: stored.profileDir ?? base.profileDir,
		autoCheckin: stored.autoCheckin ?? base.autoCheckin,
		projectId: stored.projectId ?? base.projectId,
		projectName: stored.projectName ?? base.projectName,
		imagegenPort: stored.imagegenPort ?? base.imagegenPort,
		imagegenToken: stored.imagegenToken ?? base.imagegenToken
	};
}
/**
* Persist one field, atomically.
*
* Write-temp-then-rename rather than a direct write: a crash mid-write would
* otherwise leave a truncated JSON file, and `readStoredSettings` would then
* silently fall back to the Loader config — the exact "my setting vanished"
* symptom this module exists to remove.
*/
function writeStoredSetting(field, value, path = settingsFilePath()) {
	if (field !== "enabledModelIds" && field !== "toolEmulation" && field !== "profileDir" && field !== "autoCheckin" && field !== "projectId" && field !== "projectName" && field !== "imagegenPort" && field !== "imagegenToken") throw new Error(`field ${field} is not persistable`);
	const next = { ...readStoredSettings(path) };
	if (field === "enabledModelIds") {
		if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) throw new Error(`invalid value for ${field}`);
		next.enabledModelIds = value.filter((entry) => typeof entry === "string");
	} else if (field === "toolEmulation" || field === "autoCheckin") {
		if (typeof value !== "boolean") throw new Error(`invalid value for ${field}`);
		if (field === "toolEmulation") next.toolEmulation = value;
		else next.autoCheckin = value;
	} else if (field === "projectName") {
		if (typeof value !== "string") throw new Error(`invalid value for ${field}`);
		const trimmedName = value.trim();
		if (trimmedName === "") delete next.projectName;
		else next.projectName = trimmedName;
	} else if (field === "imagegenPort") {
		if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`invalid value for ${field}`);
		if (value !== 0 && (value < 1024 || value > 65535)) throw new Error(`${field} must be 0 or between 1024 and 65535`);
		if (value === 0) delete next.imagegenPort;
		else next.imagegenPort = value;
	} else if (field === "imagegenToken") {
		if (typeof value !== "string") throw new Error(`invalid value for ${field}`);
		const trimmedToken = value.trim();
		if (trimmedToken === "") delete next.imagegenToken;
		else next.imagegenToken = trimmedToken;
	} else if (field === "projectId") {
		if (typeof value !== "string") throw new Error(`invalid value for ${field}`);
		const trimmed = value.trim();
		if (trimmed === "") delete next.projectId;
		else if (!/^\d{10,20}$/.test(trimmed)) throw new Error(`${field} must be a numeric project id`);
		else next.projectId = trimmed;
	} else {
		if (typeof value !== "string") throw new Error(`invalid value for ${field}`);
		next.profileDir = value;
	}
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid.toString()}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
		renameSync(temp, path);
		try {
			chmodSync(path, 384);
		} catch {}
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {}
		throw error;
	}
}
//#endregion
export { loadAccountCredentials as $, CHAT_AGENT_MODE as $n, listProjects as $t, peekModels as A, clearCredentialCache as An, needDeepThinkValue as Ar, buildChatBody as At, normalizeWindow as B, sealAccountSecrets as Bn, createProject as Bt, DISCOVERY_TTL_MS as C, terminateBrowser as Cn, enabledModelsOf as Cr, RUNTIME_VERSION as Ct, isDiscoveredTaskModel as D, CREDENTIAL_TTL_MS$1 as Dn, isKnownModelId as Dr, applyRenewals as Dt, invalidateDiscovery as E, CORE_AUTH_COOKIE_NAMES as En, inputSkillOf as Er, TOOL_LOCAL_UPLOAD_ENDPOINT as Et, fetchQuota as F, loadBrowserCredentials as Fn, classifyDoubaoFailure as Ft, accountCandidates as G, describeProfileLocation as Gn, fetchAccountIdentity as Gt, quotaAmounts as H, unsealAccountSecret as Hn, describeDoubaoFailure as Ht, findWindow as I, loadDoubaoCredentials as In, clearRiskCircuit as It, exportAccounts as J, homeDir as Jn, isInvalidParamFailure as Jt, activeAccountId as K, extractUserDataDir as Kn, invalidateRenewals as Kt, formatDuration as L, restoreBrowserCredentials as Ln, collectBlocks as Lt, QUOTA_REQUEST_TIMEOUT_MS as M, hasBrowserCredentials as Mn, supportsImageInput as Mr, buildHeaders as Mt, QUOTA_TTL_MS as N, hasQuarantinedBrowserCredentials as Nn, supportsReasoning as Nr, buildQueryUrl as Nt, liveModels as O, REQUIRED_COOKIE_NAMES as On, isTaskModel as Or, applyTaskBookkeeping as Ot, evaluateQuotaExhausted as P, invalidateCredentialCache as Pn, chat as Pt, listAccounts as Q, setProfileOverride as Qn, isTaskBookkeeping as Qt, invalidateQuotaCache as R, saveBrowserCredentials as Rn, consumeStream as Rt, toolEmulationOf as S, readBrowserFingerprint as Sn, doubaoCatalogEntries as Sr, QUOTA_ENDPOINT as St, discoverModels as T, parseFrames as Tn, findReasoningLevel as Tr, TOOL_LOCAL_COMPLETE_ENDPOINT as Tt, quotaResetPhrase as U, unsealAccountSecrets as Un, ensureProject as Ut, peekQuota as V, setActiveCredentialProvider as Vn, deleteProject as Vt, remainingTotal as W, PROFILE_ENV as Wn, extractModel as Wt, installAccountProvider as X, looksLikeProfile as Xn, isRetryableFailure as Xt, importAccounts as Y, listDoubaoProfiles as Yn, isProjectRejectedFailure as Yt, invalidateAccountCredentialCache as Z, resolveUserProvided as Zn, isRiskChallengeFailure as Zt, imagegenTokenOf as _, openOfficialChat as _n, TASK_AGENT_MODE as _r, DOUBAO_VERSION as _t, Config as a, taskModeEnabled as an, DOUBAO_DEFAULT_MODEL_ID as ar, setAccountPool as at, projectIdOf as b, captureBrowserFingerprint as bn, TASK_SANDBOX_AUTH_ALLOW_ALL as br, PROJECT_DELETE_ENDPOINT as bt, IMAGEGEN_TOKEN_FIELD as c, withImagePrefix as cn, DOUBAO_MAX_TOKENS as cr, listActivities as ct, PROJECT_NAME_FIELD as d, dedupeCalls as dn, DOUBAO_PROVIDER_DISPLAY_NAME as dr, ACTION_BAR_BRIEF_LIST_ENDPOINT as dt, probeAccount as en, CREATION_BLOCK_TYPE as er, prefetchAccountCredentials as et, TOOL_EMULATION_FIELD as f, parseToolCalls as fn, DOUBAO_REASONING_LEVELS as fr, BREAK_STREAM_ENDPOINT as ft, imagegenPortOf as g, browserRelayEnabled as gn, SKILL_CARRIER_MODEL_ID as gr, DOUBAO_ERROR_HINTS as gt, enabledIdsOf as h, browserRelayAvailable as hn, NO_THINKING_MODEL_IDS as hr, DEFAULT_BOT_ID as ht, AUTO_CHECKIN_FIELD as i, streamChat as in, DOUBAO_CONTEXT_WINDOW as ir, revokeActiveAccountSession as it, refreshDiscovery as j, clearQuarantinedBrowserCredentials as jn, reasoningLevelOf as jr, buildGeneralTaskParam as jt, menuMode as k, clearBrowserCredentials as kn, levelIdOf as kr, assembleReplyText as kt, PROFILE_DIR_FIELD as l, TOOL_FENCE_LANGUAGE as ln, DOUBAO_MODELS as lr, recordActivity as lt, effectiveIds as m, toolResultAsText as mn, DOUBAO_UNAVAILABLE_MODELS as mr, CLIENT_PARAMS as mt, withStoredSettings as n, riskCircuitRemainingMs as nn, DEEP_THINK_ON as nr, removeAccount as nt, ENABLED_MODEL_IDS_FIELD as o, taskWorkspaceOf as on, DOUBAO_IMAGE_MODEL_ID as or, setActiveAccount as ot, autoCheckinOf as p, taskWorkspaceOperationsToDshCalls as pn, DOUBAO_SKILLS as pr, CHAT_ENDPOINT as pt, autoSwitchEnabled as q, findDoubaoUserDataDir as qn, isContentModerationNotice as qt, writeStoredSetting as r, stopGeneration as rn, DEFAULT_REASONING_LEVEL_ID as rr, renameAccount as rt, IMAGEGEN_PORT_FIELD as s, unsupportedLocalTaskResult as sn, DOUBAO_IMAGE_MODEL_NAME as sr, clearActivities as st, readStoredSettings as t, remainingRiskCooldown as tn, DEEP_THINK_OFF as tr, registerLoggedInAccount as tt, PROJECT_ID_FIELD as u, buildToolContract as un, DOUBAO_PROVIDER as ur, ACCOUNT_ENDPOINT as ut, isConfigured as v, uploadImagesViaPage as vn, TASK_RUNTIME_CLOUD_VM as vr, DoubaoUpstreamError as vt, discoverAllCachedModels as w, writeBrowserFingerprint as wn, findDoubaoModel as wr, TOOL_LOCAL_ACK_ENDPOINT as wt, projectNameOf as x, findBrowser as xn, discoverDoubaoModels as xr, PROJECT_LIST_ENDPOINT as xt, profileDirOf as y, browserLogin as yn, TASK_RUNTIME_LOCAL_PC as yr, PROJECT_CREATE_ENDPOINT as yt, millisUntilReset as z, sealAccountSecret as zn, createBlockCollectState as zt };
