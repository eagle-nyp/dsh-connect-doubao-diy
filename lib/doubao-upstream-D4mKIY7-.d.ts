//#region src/doubao-auth.d.ts
interface DoubaoCredentials {
  /** Cookie pairs ready for a `Cookie:` header. */
  header: string;
  /** Individual pairs, for selective use (e.g. msToken in a query string). */
  pairs: Map<string, string>;
  /** True when a usable session was loaded. */
  ok: boolean;
  /** Human-readable reason when `ok` is false. Never contains a secret. */
  reason?: string;
}
/**
 * How long a loaded session stays in the process cache.
 *
 * Not a security boundary: unsealing costs a child process on Windows (DPAPI), and
 * every upstream call wants the header, so the cache is what keeps a chat turn
 * from spawning one process per request. Doubao rotates its own cookies
 * server-side; the first rejected request is the accurate expiry signal.
 */
declare const CREDENTIAL_TTL_MS: number;
/**
 * Core cookie names Doubao actually requires to authenticate an account.
 *
 * `browserLogin()` still waits briefly for the full 9-cookie jar below so
 * anti-bot and expiry cookies (`sid_guard`, `ttwid`, `s_v_web_id`, ...) are
 * captured whenever issued, while `loadBrowserCredentials()` will not discard an
 * otherwise working session merely because an auxiliary tracking cookie was
 * blocked or delayed on a user's machine.
 */
declare const CORE_AUTH_COOKIE_NAMES: readonly ["sessionid", "sessionid_ss", "sid_tt", "uid_tt"];
/**
 * Full cookie set Doubao's web/client stack normally sets.
 * Verified in M1/M2: this exact set authenticated while the app was closed.
 */
declare const REQUIRED_COOKIE_NAMES: readonly ["sessionid", "sessionid_ss", "sid_tt", "sid_guard", "uid_tt", "ttwid", "odin_tt", "passport_csrf_token", "s_v_web_id"];
/**
 * Seal a secret for the account registry.
 *
 * The registry stores many sessions in one file, so it cannot reuse the
 * single-session file helpers above. The primitive is the same one: DPAPI on
 * Windows, AES-256-GCM under `~/.dsh/doubao-credentials.key` elsewhere. Kept
 * as a narrow export instead of a public "encrypt anything" surface.
 */
declare function sealAccountSecret(plaintext: Buffer): Buffer;
/** Reverse {@link sealAccountSecret}; throws on tampering or a foreign key. */
declare function unsealAccountSecret(sealed: Buffer): Buffer;
/**
 * Seal many secrets in ONE helper process instead of one process each.
 *
 * Same primitive and same failure behaviour as {@link sealAccountSecret} — a
 * seal that cannot be performed still throws — but an account pool that imports
 * five sessions pays one PowerShell start-up instead of five.
 */
declare function sealAccountSecrets(plaintexts: readonly Buffer[]): Buffer[];
/**
 * Unseal many secrets in ONE helper process.
 *
 * `undefined` marks a blob that did not open — rejected, tampered with, or
 * sealed by another user or machine. It is deliberately not an exception: the
 * registry keeps every other account's answer, and an account whose session
 * cannot be read is already reported as "needs a fresh sign-in", which is the
 * same thing the caller would do with a caught throw.
 */
declare function unsealAccountSecrets(sealed: readonly Buffer[]): Array<Buffer | undefined>;
/** Seal browser-harvested cookies to disk. Throws if sealing fails. */
/**
 * Persist a browser session, optionally without touching the quarantine.
 *
 * `keepQuarantine` exists for COOKIE ROTATION. A rotated `x-ms-token` is not a
 * new sign-in, so it must not delete the parked session that 「恢复上次登录」
 * depends on — clearing it there would quietly turn a background refresh into
 * the loss of the user's only recoverable copy.
 */
declare function saveBrowserCredentials(pairs: Map<string, string>, options?: {
  keepQuarantine?: boolean;
}): void;
/** Read the sealed browser session, or `undefined` when absent/unusable. */
declare function loadBrowserCredentials(): DoubaoCredentials | undefined;
/** True when a sealed browser session exists on disk. */
declare function hasBrowserCredentials(): boolean;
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
declare function clearBrowserCredentials(): void;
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
declare function restoreBrowserCredentials(): boolean;
/** True when a revoked session is still parked and could be restored. */
declare function hasQuarantinedBrowserCredentials(): boolean;
/**
 * Delete a parked revoked session.
 *
 * Called once a fresh sign-in succeeds, so the parked file cannot outlive it as
 * a restorable SECOND account: 「恢复上次登录」 would otherwise put the user back
 * on the account they just signed out of.
 */
declare function clearQuarantinedBrowserCredentials(): void;
declare function setActiveCredentialProvider(provider: {
  read: (force?: boolean) => DoubaoCredentials | undefined;
  invalidate: () => void;
} | undefined): void;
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
declare function loadDoubaoCredentials(options?: {
  force?: boolean;
}): DoubaoCredentials;
/** Drop the in-memory cache. Used by tests and by explicit user refresh. */
declare function invalidateCredentialCache(): void;
/**
 * Revoke the sealed session on disk as well.
 *
 * Called when the server refuses the session. Replacing it needs a fresh QR
 * scan, so keeping the file would only make every later request fail the same
 * way while the card still showed a signed-in account — the user's fix
 * (「重新登录」) would then look like it had no effect. Deleting it makes the
 * next request say "log in", which is the truth.
 */
declare function clearCredentialCache(): void;
//#endregion
//#region src/doubao-catalog.d.ts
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
declare const DOUBAO_PROVIDER = "doubao";
/** Shown in the DSH model picker. */
declare const DOUBAO_PROVIDER_DISPLAY_NAME = "豆包（Doubao）";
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
declare const DOUBAO_CONTEXT_WINDOW = 256000;
/**
 * Output ceiling, in tokens.
 *
 * Deliberately modest: the compaction trigger is `W − O − headroom`, so a
 * large reservation here would shrink the usable input window for no gain —
 * Doubao's subscription quota, not this number, is the real bound on replies.
 */
declare const DOUBAO_MAX_TOKENS = 8192;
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
declare const CHAT_AGENT_MODE = 2;
/** 「工作任务」 mode. Requires the `tool_local` responder — see `doubao-upstream.ts`. */
declare const TASK_AGENT_MODE = 1;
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
declare const TASK_RUNTIME_CLOUD_VM = 1;
declare const TASK_RUNTIME_LOCAL_PC = 2;
/**
 * Sandbox authorisation level.
 *
 * `2` is what the client sends with its 「全部允许」 authorisation setting (read
 * off the same captured task request). The cloud uses it to decide how freely it
 * may plan file and command actions inside the declared workspace.
 */
declare const TASK_SANDBOX_AUTH_ALLOW_ALL = 2;
/**
 * A reasoning-effort level.
 *
 * `level` is Doubao's own ordinal and maps onto the wire as
 * `reasoning_effort` and `need_deep_think = 10000 + level`.
 *
 * `level` IS Doubao's `reasoning_effort` — the two are the same number, not two
 * parallel scales. It also feeds `need_deep_think = 10000 + level` and
 * `ext.use_deep_think`. So 高 is `reasoning_effort: 5` AND
 * `need_deep_think: 10005`; there is no separate "tier" numbering anywhere.
 *
 * All three values were read off the running desktop app by diffing the config
 * it re-serialises when the level is switched (M8 续二). They are not inferred
 * and not extrapolated from a pattern.
 */
interface DoubaoReasoningLevel {
  /**
   * DSH-facing label. The five this catalog names are `low|mid|high|xhigh|max`,
   * but the client menu is not limited to them (自动 publishes 中 at ordinal 8), so
   * an unnamed ordinal carries its own decimal spelling instead of being dropped.
   */
  id: 'low' | 'mid' | 'high' | 'xhigh' | 'max' | (string & {});
  name: string;
  /** The value sent as `reasoning_effort`; also `need_deep_think - 10000`. */
  level: number;
  /** True when `level` was observed on the running client. */
  verified: boolean;
}
declare const DOUBAO_REASONING_LEVELS: readonly DoubaoReasoningLevel[];
/** The level used when a request names none. Verified on the wire. */
declare const DEFAULT_REASONING_LEVEL_ID = "high";
/** Reasoning level for an id, falling back to the default. */
declare function findReasoningLevel(id: string | undefined): DoubaoReasoningLevel;
/** The catalog entry for a wire ordinal, or undefined for one it does not know. */
declare function reasoningLevelOf(ordinal: number | undefined): DoubaoReasoningLevel | undefined;
/**
 * The wire spelling of an ordinal.
 *
 * `model_extra_params.reasoning_effort` for 2.1 Lite is a STRING in the captured
 * request, and that string is the level's name-id, not its number. An ordinal
 * with no catalog entry falls back to its own decimal form, so a level Doubao
 * adds later still travels instead of snapping back to 高.
 */
declare function levelIdOf(ordinal: number): string;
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
declare const DEEP_THINK_OFF = 0;
declare const DEEP_THINK_ON = 3;
/** `need_deep_think` value for the switch state. */
declare function needDeepThinkValue(deepThink: boolean): number;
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
declare const DOUBAO_SKILLS: {
  readonly freeChat: 0;
  readonly write: 2;
  readonly imageGen: 3;
  readonly search: 4;
  readonly translate: 5;
  readonly read: 6;
  readonly webpage: 7;
  readonly deepSearch: 8;
  readonly musicGen: 9;
  readonly edu: 11;
  readonly codeInterpreter: 13;
  readonly codeAssistant: 16;
  readonly videoGeneration: 17;
  readonly aiPPT: 18;
};
type DoubaoSkillName = keyof typeof DOUBAO_SKILLS;
/** The `ext.input_skill` JSON string for a skill; undefined means plain chat. */
declare function inputSkillOf(skill: DoubaoSkillName | undefined): string | undefined;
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
declare const CREATION_BLOCK_TYPE = 2074;
/**
 * DSH-side alias for "generate an image".
 *
 * NOT a Doubao `model_item_key` — Doubao has no model by this name. Selecting it
 * makes the shim send an ordinary chat turn with `input_skill: imageGen`, and
 * Doubao answers with Seedream. Keeping it in the catalog is what puts 生图 in
 * DSH's model picker without inventing a second UI.
 */
declare const DOUBAO_IMAGE_MODEL_ID = "image-gen";
declare const DOUBAO_IMAGE_MODEL_NAME: string;
/** The chat model a skill turn rides on: the app's own default. */
declare const SKILL_CARRIER_MODEL_ID = "0";
interface DoubaoModelInfo {
  /**
   * Catalog id, and the exact `model_item_key` to put on the wire. These are the
   * same string on purpose: DSH keys every join on the model id, so keeping them
   * identical removes a translation layer that could only be wrong.
   */
  id: string;
  /** UI name, verbatim from the desktop app's picker. */
  name: string;
  /**
   * Status badge shown next to the name, exactly as the app renders it.
   * `undefined` when the app shows no badge.
   *
   * Note 「即将下线」 is NOT a property of the Turbo model: the app publishes
   * TWO Turbo entries and only the retiring one carries it.
   */
  badge?: string;
  /**
   * Whether this route can actually think.
   *
   * NOT the same as "the app shows a reasoning-effort picker for it": the picker
   * is drawn from the app's own model menu, while this flag is what DSH uses to
   * decide whether to offer 低/中/高 at all. Measured 2026-11-07 — see
   * {@link NO_THINKING_MODEL_IDS}.
   */
  reasoning: boolean;
  /** True when the model runs in 「工作任务」 (`mode_id: "3"`, `agent_mode: 1`) mode. */
  taskMode?: boolean;
  /**
   * Billing-multiplier tag exactly as the client menu renders it ("0.65x"), or
   * a campaign label ("限时优惠 0.01x").
   *
   * DISPLAY ONLY. The plugin bills nothing and cannot verify what the server will
   * charge, so this is the client's own claim, shown unchanged and attributed.
   */
  rate?: DoubaoModelRate;
  /**
   * The thinking levels THIS model offers, in the client menu's own order.
   *
   * Absent on entries read from the IndexedDB cache (that source carries no
   * config) and on the static catalog, where the catalog-wide list applies. It
   * matters because the menu is per-model: GLM publishes 低/高/最高 while 2.1 Lite
   * publishes 低/中/高, so one shared list is wrong for at least one of them.
   */
  reasoningOptions?: readonly DoubaoReasoningOption[];
}
/** A menu tag that states a price multiplier or a campaign. */
interface DoubaoModelRate {
  /** The tag text verbatim, e.g. "0.65x" or "限时优惠 0.01x". */
  text: string;
  /** `ratio` is a plain multiplier; `promo` is a campaign label. */
  kind: 'ratio' | 'promo';
}
/** One selectable thinking level, as the client declares it for ONE model. */
interface DoubaoReasoningOption {
  /** Doubao's ordinal, sent as `reasoning_effort`. */
  level: number;
  /** The client's own label for it (低 / 中 / 高 / 极高 / 最高). */
  name: string;
}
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
declare const DOUBAO_MODELS: readonly DoubaoModelInfo[];
/** True when `id` is a 「工作任务」-mode model (`seed-lite-7b`, `5`, `9`). */
declare function isTaskModel(id: string | undefined): boolean;
/**
 * Entries that exist in the desktop app but are deliberately NOT offered here.
 *
 * Kept as data rather than a comment so the README and any future UI can state
 * the reason from one place — and so re-adding one is a deliberate act that has
 * to confront this note.
 */
declare const DOUBAO_UNAVAILABLE_MODELS: readonly {
  id: string;
  name: string;
  reason: string;
}[];
/**
 * The model used when a request names none.
 *
 * 「豆包 快速」 is the app's own chat-mode default — `menuConfV2`'s
 * `default_select_mode_map.chat` points at it — so leaving it unnamed here
 * reproduces what the desktop app would have done. Spelled out rather than
 * taken from `DOUBAO_MODELS[0]`, so reordering the list cannot silently change
 * which model an unconfigured session gets.
 */
declare const DOUBAO_DEFAULT_MODEL_ID = "0";
/**
 * Catalog entry for a model id, falling back to {@link DOUBAO_DEFAULT_MODEL_ID}.
 *
 * An id the catalog does not know resolves to the default rather than throwing:
 * a stale id in a saved session should degrade to a working model, not break
 * the request. `describeRequestedModel` in the shim is what surfaces the miss.
 */
declare function findDoubaoModel(id: string | undefined, discovered?: readonly DoubaoModelInfo[]): DoubaoModelInfo;
/** All Doubao routes accept attachments here. Interpretation is decided upstream. */
declare function supportsImageInput(id: string | undefined): boolean;
/** True when the key is a catalog entry this release knows by name. */
declare function isKnownModelId(id: string | undefined): boolean;
/** Entries as pi-ai-shaped descriptors, for model discovery. */
interface DiscoveredDoubaoModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  inputModalities: ('text' | 'image')[];
  reasoning: boolean;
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
declare const NO_THINKING_MODEL_IDS: ReadonlySet<string>;
/** Whether a model can think, by measurement rather than by menu declaration. */
declare function supportsReasoning(id: string): boolean;
/**
 * Publish the catalog as pi-ai model descriptors.
 *
 * `models` defaults to the static list but is normally the DISCOVERED one — the
 * caller passes whatever the client cache currently reports, so a model Doubao
 * ships appears without a plugin release.
 */
declare function discoverDoubaoModels(models?: readonly DoubaoModelInfo[]): DiscoveredDoubaoModel[];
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
declare function enabledModelsOf(enabledIds: string[] | undefined, models?: readonly DoubaoModelInfo[]): DoubaoModelInfo[];
/** One catalog entry as the card's checklist consumes it. */
interface DoubaoCatalogEntry {
  /** The real `model_item_key`. */
  id: string;
  name: string;
  /** Status badge, or null when the app shows none. */
  badge: string | null;
  /** Billing-multiplier / campaign tag from the client, or null. Display only. */
  rate: DoubaoModelRate | null;
  /** Reasoning-effort levels this model offers. */
  reasoningLevels: Array<{
    id: string;
    name: string;
    level: number;
    verified: boolean;
  }>;
}
declare function doubaoCatalogEntries(models?: readonly DoubaoModelInfo[]): DoubaoCatalogEntry[];
//#endregion
//#region src/doubao-tools.d.ts
/**
 * Prompt-level tool calling for a provider that has no tool channel.
 *
 * WHY THIS EXISTS. Doubao's `/chat/completion` silently ignores an OpenAI-style
 * `tools` array — measured 2026-10-22: the request succeeded, the model used its
 * OWN server-side skills (a 「正在搜索」 block appeared) and never once referenced
 * the functions we declared. A bogus `model_item_key` is accepted the same way,
 * so this is not validation we can trigger: the field simply is not read.
 *
 * So the tools are carried in the only channel that IS read — the prompt text —
 * and the model's answer is parsed back into standard `tool_calls`. This is a
 * simulation, not a native tool channel. Parsed calls are restricted to tools
 * declared by the current DSH request; the Harness remains responsible for
 * workspace permissions and actual execution.
 *
 * WHAT WAS MEASURED (2026-11-02):
 *   9 tool calls across 5 task rounds · 0 malformed JSON · 1 duplicate call
 *   5/5 rounds converged · ~11.5s per round
 * The failure mode is repetition (there is no native stop token), not
 * malformation — hence {@link dedupeCalls} and the caller's step budget.
 *
 * @module dsh-connect-doubao-diy/tools
 */
/** One inbound OpenAI tool definition, as pi-ai sends it. */
interface InboundTool {
  type?: string;
  function?: {
    name?: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}
/** A tool call the model asked for. */
interface EmulatedToolCall {
  id: string;
  name: string;
  /** JSON string, because that is the OpenAI wire shape. */
  arguments: string;
}
/** The fence the model is told to use, and that we parse back. */
declare const TOOL_FENCE_LANGUAGE = "doubao-tool";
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
declare function buildToolContract(tools: readonly InboundTool[]): string;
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
declare function parseToolCalls(text: string, declaredTools: readonly InboundTool[], makeId?: (index: number) => string): {
  calls: EmulatedToolCall[];
  text: string;
  rejectedCalls: boolean;
};
/**
 * Convert a conservative subset of task-local filesystem operations into
 * functions declared by this DSH request. This helper never accesses disk.
 */
declare function taskWorkspaceOperationsToDshCalls(input: unknown, declaredTools: readonly InboundTool[]): {
  calls: EmulatedToolCall[];
  reason?: string;
};
declare function dedupeCalls(calls: readonly EmulatedToolCall[]): EmulatedToolCall[];
/**
 * Fold a tool result into the flattened prompt.
 *
 * Doubao's endpoint takes one text block, so the OpenAI `role: "tool"` message
 * has to become text. The `[tool result]` prefix is what the contract above
 * promises, and it is what the probe measured against.
 */
declare function toolResultAsText(name: string | undefined, content: unknown): string;
//#endregion
//#region src/doubao-upstream.d.ts
declare const CHAT_ENDPOINT = "https://www.doubao.com/chat/completion";
declare const QUOTA_ENDPOINT = "https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/";
declare const ACCOUNT_ENDPOINT = "https://www.doubao.com/passport/account/info/v2/";
declare const TOOL_LOCAL_ACK_ENDPOINT = "https://www.doubao.com/alice/office/tool_local/msg/ack";
declare const TOOL_LOCAL_UPLOAD_ENDPOINT = "https://www.doubao.com/alice/office/tool_local/upload_command_result";
declare const TOOL_LOCAL_COMPLETE_ENDPOINT = "https://www.doubao.com/alice/office/tool_local/msg/complete";
declare const ACTION_BAR_BRIEF_LIST_ENDPOINT = "https://www.doubao.com/alice/slot/action_bar_v3/brief_list";
declare const BREAK_STREAM_ENDPOINT = "https://www.doubao.com/im/message/break_stream_msg";
/**
 * Client version strings. These are the desktop app build this was last
 * verified against (M9), and they MOVE with every Doubao release — a newer app
 * sends different values here and a very old one will eventually stop being
 * accepted. Re-check them whenever Doubao auto-updates; the risk-control layer
 * compares them against the session it sees.
 */
declare const DOUBAO_VERSION = "2.31.4";
declare const RUNTIME_VERSION = "3.39.0";
/**
 * Frozen, non-secret client identity.
 *
 * These are constant across Doubao sessions and are NOT credentials. Keeping
 * them fixed is what makes an external request look like the same install to
 * the risk-control layer.
 */
declare const CLIENT_PARAMS: {
  readonly aid: "582478";
  readonly real_aid: "582478";
  readonly version_code: "20800";
  readonly pc_version: "2.31.4";
  readonly device_id: "2697515174213273";
  readonly tea_uuid: "2697515174213273";
  readonly web_id: "7677868049198630415";
  readonly fp: "verify_2697515174213273";
  readonly chromium_version: "147.0.7727.149";
  readonly runtime_version: "3.39.0";
  readonly channel: "win";
  readonly language: "zh";
  readonly region: "CN";
  readonly sys_region: "CN";
  readonly tz_name: "Asia/Shanghai";
  readonly pkg_type: "release_version";
  readonly client_platform: "pc_client";
  readonly device_platform: "web";
  readonly doubao_device_platform: "desktop";
  readonly web_platform: "desktop";
  readonly samantha_web: "1";
  readonly 'use-olympus-account': "1";
};
/**
 * Optional fingerprint captured from the SAME browser profile that produced the
 * QR-login cookies. This is local configuration, never credentials.
 *
 * Browser login and request identity are separate: a web cookie presented with
 * desktop-only ids, UA and Referer is exactly the mismatch that can trigger
 * 710022004. The file lets this machine use its own web ids without hard-coding
 * them into the plugin or changing the login flow.
 */
interface DoubaoBrowserFingerprint {
  userAgent?: string;
  referer?: string;
  secChUa?: string;
  query?: Record<string, string>;
}
/** The default Doubao assistant; content routing means the model is chosen server-side. */
declare const DEFAULT_BOT_ID = "7338286299411103781";
/** Headers that make an external request indistinguishable from the app's. */
declare function buildHeaders(credentials: DoubaoCredentials, extra?: Record<string, string>, fingerprint?: DoubaoBrowserFingerprint | null): Record<string, string>;
declare function buildQueryUrl(endpoint: string, msToken?: string, fingerprint?: DoubaoBrowserFingerprint | null): string;
interface DoubaoMessage {
  role: 'user' | 'assistant';
  content: string;
}
interface DoubaoUsage {
  /** Input + output token accounting when the server reports it. */
  promptTokens?: number;
  completionTokens?: number;
}
/** Server-reported context window breakdown from Doubao's `context_window_usage`. */
interface DoubaoContextWindowUsage {
  systemPrompt: number;
  messages: number;
  skills: number;
  tools: number;
  totalWindowSize: number;
  /** Sum of systemPrompt + messages + skills + tools reported by upstream. */
  totalUsed: number;
}
/** Optional timing and window telemetry emitted on upstream SSE frames. */
interface DoubaoUpstreamTelemetry {
  contextWindowUsage?: DoubaoContextWindowUsage;
  ackCostMs?: number;
  firstPacketCostMs?: number;
  finishTimeMs?: number;
  finishReasonChat?: string;
}
/** One generated image from a creation block (`block_type: 2074`). */
interface DoubaoImage {
  /** Server task id for this creation. */
  taskId?: string;
  /** Stable asset key, e.g. `tos-cn-i-…/rc_gen_image/<uuid>.jpeg`. */
  key?: string;
  /** Best available URL: original > preview > thumb. */
  url: string;
  width?: number;
  height?: number;
}
interface DoubaoChatResult {
  text: string;
  /** Model identifier reported by the server for this reply, if any. */
  model?: string;
  conversationId?: string;
  messageId?: string;
  reasoningText?: string;
  /** True when the server routed to a thinking-capable model. */
  thinking: boolean;
  /** Tool calls delegated to this request's declared DSH functions. */
  toolCalls?: EmulatedToolCall[];
  /**
   * Images produced by a skill turn (`input_skill: imageGen`).
   *
   * Empty unless the request asked for a creation. The URLs are signed but
   * long-lived (`x-expires` in 2037 on the captured ones), so they can be
   * handed straight to the user or downloaded.
   */
  images: DoubaoImage[];
  /**
   * The agent the server says served this turn (`intention_agent_name`).
   *
   * Not a model identifier — it names the server-side AGENT, which is how a
   * 「工作任务」 turn becomes visible at all: chat turns and task turns use the
   * same endpoint and the same stream, and this field is the only read-back
   * evidence of which one was actually used.
   */
  intentionAgent?: string;
  /** Server-side telemetry parsed from `ext.context_window_usage` and timing tags. */
  telemetry?: DoubaoUpstreamTelemetry;
}
/**
 * Extra evidence about a failure, carried on the error itself.
 *
 * Classification needs more than the business code: an HTTP status, whether
 * the transport (fetch/reader) failed, and whether the answer was cut off all
 * map to different kinds and different retry decisions. Keeping that evidence
 * on the error means the classifier never has to re-derive it from a message
 * string, and a throw site can declare its own class when the shape is
 * unusual (`kind`).
 */
interface DoubaoUpstreamErrorMeta {
  /** HTTP status of the failing response, when there was one. */
  httpStatus?: number;
  /** The socket/fetch itself failed — the server never answered. */
  transport?: boolean;
  /** The stream ended before the reply did: the answer is partial. */
  truncated?: boolean;
  /** Classify as this kind regardless of code/status. */
  kind?: DoubaoErrorKind;
  /**
   * The plugin refused the turn locally, before any byte reached the network.
   *
   * Needed because a local cooldown reuses the upstream risk-control code and
   * message shape: without this flag a blocked retry looks identical to a fresh
   * challenge, and recovery logic would try to "rescue" a turn that never ran.
   */
  local?: boolean;
}
declare class DoubaoUpstreamError extends Error {
  readonly code?: number | undefined;
  readonly rateLimited: boolean;
  readonly httpStatus: number | undefined;
  readonly transport: boolean;
  readonly truncated: boolean;
  readonly kindHint: DoubaoErrorKind | undefined;
  readonly local: boolean;
  constructor(message: string, code?: number | undefined, rateLimited?: boolean, meta?: DoubaoUpstreamErrorMeta);
}
/** Per-request knobs. Every field is optional and every default reproduces the
 *  desktop app's own behaviour, so an un-parameterised call is unchanged. */
interface ChatRequestOptions {
  /** Continue an existing conversation instead of opening a new one. */
  conversationId?: string;
  /**
   * The `model_item_key` to request — one of {@link DOUBAO_MODELS}.
   *
   * Defaults to 自动, matching what the app sends when the user has not chosen.
   * Forwarded VERBATIM: the values are a mix of string slugs and numeric enums,
   * so they must never be parsed to a number.
   */
  modelKey?: string;
  /**
   * Doubao SKILL to run the turn under — the capability axis.
   *
   * Orthogonal to `modelKey`: `imageGen` (3) makes Doubao answer with a
   * creation block (real generated images) while still riding the chat
   * endpoint. Verified live 2026-11-02: `input_skill: {skill_id:"3",
   * skill_type:3}` returns `rc_gen_image/*.jpeg` from Seedream 5.0.
   */
  skill?: DoubaoSkillName;
  /**
   * Reasoning effort: `low` | `mid` | `high`, mapping to `reasoning_effort`
   * 3 / 4 / 5.
   *
   * Defaults to 高 (5), the level the desktop app itself starts on. All three
   * values were read off the running client — see {@link DOUBAO_REASONING_LEVELS}.
   */
  reasoningLevel?: 'low' | 'mid' | 'high' | 'xhigh' | 'max';
  /**
   * `option.agent_mode` / `ext.agent_mode`.
   *
   * VERIFIED: the desktop app sends 1 for BOTH ordinary chat and a 「工作任务」
   * (a real 2026-09-15 task request carries 1). Kept explicit so these small
   * integers are never confused with the numeric model keys, which are also
   * small integers.
   */
  agentMode?: number;
  /**
   * Images to attach to THIS turn, already uploaded through the official page.
   *
   * Doubao has no base64 or URL channel on `/chat/completion`: an image travels
   * as its own `block_type: 10052` attachment block beside the text block, and
   * the block only names a resource `uri` the object store already holds. The
   * uri is therefore produced by an upload FIRST — see `uploadImageViaPage` —
   * and this option only carries the finished reference.
   *
   * Empty or absent keeps the request byte-identical to a text-only turn.
   */
  images?: DoubaoImageAttachment[];
  /** Local image diagnostics; never serialized into the chat body. */
  visionStage?: (stage: string, value?: number) => void;
  /**
   * Send the request as a 「工作任务 · 本地电脑」 instead of a plain chat.
   *
   * DEFAULT IS OFF, and it turns on two ways: selecting a 「工作任务」 model
   * (`isTaskModel(modelKey)`) does it implicitly, or setting
   * `DSH_DOUBAO_TASK=1` in the host environment does it explicitly. (This
   * comment used to claim "defaults to true", which was wrong in both
   * directions — `taskModeEnabled` returns `false` when nothing asks for it.)
   *
   * What travels: `ext.general_task_param` as a JSON *string* — the client's own
   * shape, transcribed from a captured request. Its presence is what makes the
   * server treat the turn as a task (the client's `is_general_task` check is
   * `!!ext.general_task_param`); `agent_mode` stays 1.
   */
  taskMode?: boolean;
  /** Never retry a work-only selection as ordinary chat. */
  taskOnly?: boolean;
  /**
   * Serve this turn through the official page even though the relay switch is
   * off. Used only by the risk-control rescue, which has already proved that
   * the direct path is being challenged.
   */
  forceRelay?: boolean;
  /**
   * Ask for the 深度思考 pass (probe knob; see `buildChatBody`).
   */
  deepThink?: boolean;
  /**
   * Continue the conversation named by {@link ChatRequestOptions.conversationId}
   * instead of opening a new one.
   *
   * The client sends `need_create_conversation: false` plus the id it got back;
   * omitting both starts a fresh thread. Set by the shim from its own
   * conversation store (see `doubao-session.ts`).
   */
  continueConversation?: boolean;
  /**
   * Directory the task declares as its workspace.
   *
   * The cloud plans against these paths, so they must be real on THIS machine.
   * Defaults to `DSH_DOUBAO_WORKSPACE`, then `process.cwd()`.
   */
  workspace?: string;
  /** DSH functions declared on this request; never expanded to undeclared tools. */
  declaredTools?: readonly InboundTool[];
  /**
   * Create the conversation inside a Doubao project.
   *
   * The project must be bound while the conversation is BORN: the client sends
   * `option.conversation_init_option.project_id` and repeats it in
   * `ext.general_task_param.task_input_json.project_context`. A conversation
   * created outside a project cannot be moved in afterwards — the move endpoint
   * rejects it with 712017004 （违反约束条件）, measured 2026-11-29 — so this is the
   * only reliable route. Ignored when {@link conversationId} continues a thread
   * that already has a home.
   */
  project?: ProjectBinding;
}
/** A Doubao project, in the two shapes the wire wants it. */
interface ProjectBinding {
  /** Numeric project id, e.g. `38437326922973186`. */
  projectId: string;
  /** Display name, echoed into `project_context`; optional but improves logs. */
  projectName?: string;
}
/** Whether a request asks for local-PC task mode. Default: OFF — see below. */
declare function taskModeEnabled(options: ChatRequestOptions): boolean;
/** The directory this machine declares to the task runtime. */
declare function taskWorkspaceOf(options: ChatRequestOptions): string;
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
declare function buildGeneralTaskParam(localMessageId: string, workspace: string, prompt?: string, project?: ProjectBinding): Record<string, unknown>;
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
declare function withImagePrefix(prompt: string, options?: ChatRequestOptions): string;
/** One already-uploaded image, ready to be referenced by a request block. */
interface DoubaoImageAttachment {
  /** Resource id: `<bucket-or-service>/<object>.png`, exactly as the upload produced. */
  uri: string;
  /** Display name the app would show; cosmetic, but the client always sends one. */
  name?: string;
  /** Pixel size when known; 0 is accepted and is what an unknown file reports. */
  width?: number;
  height?: number;
  /** `png` / `jpeg` / `webp` / `gif` — the image_ori format string. */
  format?: string;
}
declare function buildChatBody(prompt: string, options?: ChatRequestOptions): {
  messages: {
    local_message_id: `${string}-${string}-${string}-${string}-${string}`;
    message_status: number;
    content_block: ({
      block_type: number;
      block_id: `${string}-${string}-${string}-${string}-${string}`;
      parent_id: string;
      meta_info: never[];
      append_fields: never[];
      content: {
        attachment_block: {
          attachments: {
            type: number;
            identifier: `${string}-${string}-${string}-${string}-${string}`;
            image: {
              name: string;
              uri: string;
              image_ori: {
                url: string;
                width: number;
                height: number;
                format: string;
                url_formats: {};
              };
            };
            parse_state: number;
            review_state: number;
            upload_status: number;
            progress: number;
            src: string;
          }[];
        };
        pc_event_block: string;
      };
    } | {
      block_type: number;
      block_id: `${string}-${string}-${string}-${string}-${string}`;
      parent_id: string;
      meta_info: never[];
      append_fields: never[];
      content: {
        text_block: {
          text: string;
          icon_url: string;
          icon_url_dark: string;
          summary: string;
        };
        pc_event_block: string;
      };
    })[];
  }[];
  option: {
    conversation_init_ext: {
      model_item_key: string;
      reasoning_effort: string;
      mode_id: string;
    };
    regen_query_id: never[];
    edit_query_id: never[];
    regen_instruction: string;
    no_replace_for_regen: boolean;
    message_from: number;
    shared_app_name: string;
    shared_app_id: string;
    sse_recv_event_options: {
      support_chunk_delta: boolean;
    };
    support_lazy_fetch_stream: boolean;
    is_ai_playground: boolean;
    is_old_user: boolean;
    general_task_param: Record<string, unknown> | {
      server_do_compare: boolean;
    };
    recovery_option: {
      is_recovery: boolean;
      req_create_time_sec: number;
      append_sse_event_scene: number;
    };
    message_storage_type: number;
    related_deleted_message_ids: {};
    connector_info_list: never[];
    model_config: {
      model_item_key: string;
      model_extra_params: Record<string, string>;
      reasoning_effort: number;
    };
    aggregate_params: {
      mention_skill_list: string;
      mention_plugin_list: string;
      mention_ext: string;
      conversation_mode: string;
      mode_id: string;
      model_item_key: string;
      agent_mode: string;
      reasoning_effort: string;
      provider_id: string;
    };
    conversation_mode?: number;
    send_message_scene: string;
    create_time_ms: number;
    collect_id: string;
    is_audio: boolean;
    answer_with_suggest: boolean;
    agent_mode: number;
    tts_switch: boolean;
    need_deep_think: number;
    click_clear_context: boolean;
    from_suggest: boolean;
    is_regen: boolean;
    is_replace: boolean;
    is_from_click_option: boolean;
    is_from_click_softlink: boolean;
    disable_sse_cache: boolean;
    select_text_action: string;
    is_select_text: boolean;
    resend_for_regen: boolean;
    scene_type: number;
    unique_key: `${string}-${string}-${string}-${string}-${string}`;
    start_seq: number;
    need_create_conversation: boolean;
    conversation_init_option: {
      need_ack_conversation: boolean;
      project_id?: string;
    };
  };
  client_meta: {
    local_conversation_id: string;
    conversation_id: string;
    bot_id: string;
    last_section_id: string;
    last_message_index: null;
    local_permissions: {
      permission_name: string;
      status: number;
    }[];
  };
  user_context: never[];
  ext: {
    input_skill?: never;
    agent_mode: string;
    use_deep_think: string;
    sub_conv_firstmet_type: string;
    general_task_param: string;
    collection_id: string;
    is_finish: string;
    conversation_init_option: string;
    commerce_credit_config_enable: string;
  } | {
    input_skill: string;
    agent_mode: string;
    use_deep_think: string;
    sub_conv_firstmet_type: string;
    general_task_param: string;
    collection_id: string;
    is_finish: string;
    conversation_init_option: string;
    commerce_credit_config_enable: string;
  };
};
interface BlockCollectState {
  thinkingIds: Set<string>;
  /** Active target for id-less `CHUNK_DELTA` frames across SSE events. */
  activeTarget?: 'thinking' | 'answer';
  /** Last seen title per thinking block id. */
  lastTitles?: Map<string, string>;
  /** Normalized thinking titles already emitted in this stream. */
  seenTitles?: Set<string>;
  /** Last seen cumulative/snapshot `text_block.summary` per block id. */
  lastSummaries?: Map<string, string>;
  /**
   * True once full CoT `text_block.text` has appeared for a thinking block.
   *
   * Deliberately NOT used to suppress later `text` frames any more: on a real
   * deep-think turn the full text keeps GROWING (the server re-sends the whole
   * reasoning so far and appends), so a gate on this flag dropped every
   * continuation and the reasoning the user saw jumped.
   */
  hasFullThinkingText?: boolean;
  /**
   * Last full `text_block.text` snapshots, keyed by block id.
   *
   * A deep-think turn sends the reasoning as CUMULATIVE snapshots, not deltas:
   * each frame carries the whole text so far. Appending them verbatim repeated
   * the whole reasoning on every frame, which is what made the streamed
   * thinking look disjointed. Keeping the previous snapshot per block lets the
   * collector emit only the增长部分, and fall back to a single append when the
   * server rewrote instead of extended.
   */
  lastTexts?: Map<string, string>;
  /**
   * Blocks whose `text_block.text` has PROVED cumulative (a later frame
   * extended an earlier one).
   *
   * The two shapes are indistinguishable on a single frame: a delta stream may
   * legitimately repeat itself ("ha" then "ha" is two tokens), while a snapshot
   * stream repeats the whole prefix. So the first repeat is emitted verbatim and
   * only an observed extension marks the block cumulative — after that, repeats
   * are recognised as replays instead of duplicated output.
   */
  cumulativeTexts?: Set<string>;
  /** True when a `10040` thinking container or thinking content appeared. */
  sawThinkingBlock?: boolean;
  hasEmittedThinking?: boolean;
  trailingNewlines?: number;
}
declare function createBlockCollectState(): BlockCollectState;
declare function collectBlocks(node: unknown, into: {
  answer: string[];
  thinking: string[];
  images?: DoubaoImage[];
}, thinkingIdsOrState: Set<string> | BlockCollectState, depth?: number): void;
/** Read the model identifier the server actually used for a reply. */
declare function extractModel(payload: unknown): string | undefined;
interface StreamCallbacks {
  /**
   * Answer text. `source` tells the two upstream shapes apart:
   * `notify` is the `STREAM_MSG_NOTIFY` opening of the reply, `chunk` is a
   * `STREAM_CHUNK`/`CHUNK_DELTA` patch. They are the two halves that
   * {@link assembleReplyText} de-duplicates, so a listener that streams live
   * needs the difference: a cumulative chunk re-sends the notify opening, and
   * forwarding both would show the first sentence twice.
   */
  onText?: (delta: string, source?: 'notify' | 'chunk') => void;
  /** Private reasoning deltas (deep-think turns); never part of the answer. */
  onThinking?: (delta: string) => void;
  onEvent?: (event: string) => void;
  /** Turn identity from `SSE_ACK`; feeds the server-side stop request. */
  onTurnIds?: (ids: {
    conversationId?: string | undefined;
    questionId?: string | undefined;
  }) => void;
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
declare function unsupportedLocalTaskResult(inputObj: Record<string, unknown>, reason?: string): Record<string, unknown>;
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
declare function isTaskBookkeeping(commandName: string, input: Record<string, unknown>): boolean;
declare function applyTaskBookkeeping(input: Record<string, unknown>, workspaceRoot?: string): Promise<{
  ok: boolean;
  message: string;
}>;
declare function remainingRiskCooldown(credentials?: DoubaoCredentials): number;
/** Milliseconds left on the local risk cooldown (0 when it is not open). */
declare function riskCircuitRemainingMs(): number;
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
declare function clearRiskCircuit(credentials?: DoubaoCredentials): void;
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
declare function streamChat(prompt: string, options?: ChatRequestOptions & {
  signal?: AbortSignal;
  callbacks?: StreamCallbacks;
  credentials?: DoubaoCredentials;
}): Promise<DoubaoChatResult>;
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
declare function invalidateRenewals(credentials?: DoubaoCredentials): void;
/** Cookie header with any rotated values overlaid. Values never leave memory. */
declare function applyRenewals(header: string): string;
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
declare function stopGeneration(credentials: DoubaoCredentials, ids: {
  conversationId: string;
  questionId: string;
}): Promise<void>;
/**
 * 豆包「项目」接口。
 *
 * 会话与项目的绑定发生在**创建时**：新建会话的 `/chat/completion` 请求在
 * `option.conversation_init_option.project_id` 里带上项目 id（并重复在
 * `ext.general_task_param.task_input_json.project_context`）。事后调用
 * `move_conversation` 补挂会被服务端以 712017004（违反约束条件）拒绝——
 * 2026-11-29 实测，所以归档只能走「出生即在项目内」，不能靠搬。
 */
declare const PROJECT_LIST_ENDPOINT = "https://www.doubao.com/im/project/list";
/** Create a project (cmd 4600). Verified 2026-11-29 against the live account. */
declare const PROJECT_CREATE_ENDPOINT = "https://www.doubao.com/im/project/create";
/** Delete a project (cmd 4602). */
declare const PROJECT_DELETE_ENDPOINT = "https://www.doubao.com/im/project/delete";
/** One project row as the account sees it. */
interface DoubaoProjectSummary {
  projectId: string;
  name: string;
  conversationCount: number;
}
interface ProjectCallOptions {
  signal?: AbortSignal;
}
declare function listProjects(credentials: DoubaoCredentials, options?: ProjectCallOptions): Promise<DoubaoProjectSummary[]>;
/**
 * Create a project and return its id.
 *
 * cmd 4600 / `create_project_uplink_body` with just `{ name }`: the server fills
 * in `display_order`, `ccm_*` and the rest itself. The created row comes back
 * under `create_project_downlink_body.project`, which is the only place the new
 * id appears.
 */
declare function createProject(credentials: DoubaoCredentials, name: string, options?: ProjectCallOptions): Promise<DoubaoProjectSummary>;
/** Delete one project (cmd 4602). Only used by tests and explicit cleanup. */
declare function deleteProject(credentials: DoubaoCredentials, projectId: string, options?: ProjectCallOptions): Promise<void>;
/**
 * Find a project by its exact display name, creating it when missing.
 *
 * This is the "配置一次名字就够" path: the user names the target project once
 * (`projectName` / `DSH_DOUBAO_PROJECT_NAME`) and the plugin adopts the id the
 * account already has, or makes the project on first use — so a fresh install
 * does not need the id pasted in from a browser session.
 */
declare function ensureProject(credentials: DoubaoCredentials, name: string, options?: ProjectCallOptions): Promise<{
  project: DoubaoProjectSummary;
  created: boolean;
}>;
declare function consumeStream(response: Response, callbacks?: StreamCallbacks): Promise<DoubaoChatResult>;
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
declare function assembleReplyText(notifyText: string, chunkText: string): string;
/**
 * Collect a complete reply. Convenience wrapper over `streamChat` for callers
 * that do not need incremental deltas.
 */
declare function chat(prompt: string, options?: ChatRequestOptions & {
  signal?: AbortSignal;
  callbacks?: StreamCallbacks;
  /** The session the caller already resolved, so it is not unsealed twice. */
  credentials?: DoubaoCredentials;
}): Promise<DoubaoChatResult>;
/**
 * Doubao's failure classes.
 *
 * Deliberately five, not the seven the WorkBuddy route needs: Doubao has a
 * single account with no pool to rotate through, so there is nothing to fail
 * over to and no failover path to classify.
 *
 *   rate_limited     710022004 — risk control wants a slider CAPTCHA. NOT a
 *                    bandwidth limit and NOT transient: the user must clear it
 *                    once in the Doubao client. Retrying in place makes the
 *                    challenge stricter, so this never enters the retry set.
 *   quota_exhausted  the account's quota windows (monthly / grant) are spent.
 *   session_dead     credentials unreadable, or the server answers with its
 *                    "session expired" business code. Fix: sign in again.
 *   network          transport failure or timeout.
 *   upstream         anything else Doubao returns.
 */
type DoubaoErrorKind = 'rate_limited' | 'quota_exhausted' | 'session_dead' | 'network' | 'upstream' |
/**
 * The account is routing to the 「工作任务」 agent, whose executing runtime is
 * the desktop app's own process.
 *
 * Kept as its own class because the fix is a single toggle, and calling it
 * `network` (which is where the old classifier dropped it) sends the user to
 * check their Wi-Fi for a problem that is one switch away from solved.
 */
'task_runtime_unavailable' |
/**
 * The prompt is larger than Doubao's own request-body ceiling.
 *
 * Measured 2026-11-22: the wall is on the UTF-8 BYTES of the message text,
 * not on tokens and not on characters — 262,144 ASCII characters pass and
 * 262,145 fail, i.e. exactly 256 KiB. Doubao answers this with 710020202
 * ("common invalid param"), the same code a dead conversation id produces,
 * which is why it used to read as an unexplained parameter error.
 *
 * Its own class because the fix is the host's, not the user's: compact and
 * retry. Reported as CONTEXT_WINDOW_EXCEEDED so that path is taken.
 */
'context_overflow' |
/**
 * Doubao's CONTENT moderation stopped the message — not the risk-control
 * slider, not a broken upstream.
 *
 * Its own class because the only fix is the user's wording: the notice itself
 * says 「涉嫌违反豆包使用规范」 and offers 反馈与举报, and resending identical
 * text only adds to the same record.
 */
'content_blocked' |
/**
 * The server refused the PROJECT the turn asked to be born in (712017004).
 *
 * Its own class because the fix belongs to the user and is in the config, not
 * in the prompt: the configured `projectId` names another account's project,
 * or one deleted since. Left in `upstream` it surfaced as a 502 「SERVER」.
 * which reads as "豆包崩了" and invites a retry -- the one action that cannot
 * help, because every retry carries the same id.
 */
'project_rejected';
/**
 * Whether the upstream rejected the request parameters outright.
 *
 * Callers that were continuing a remembered conversation should drop the id
 * after this failure — keeping it would repeat the same rejection for the rest
 * of the session TTL instead of opening a fresh thread on the next turn.
 * of the session TTL instead of opening a fresh thread.
 */
declare function isInvalidParamFailure(error: unknown): boolean;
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
declare function isProjectRejectedFailure(error: unknown): boolean;
/**
 * Map one upstream error onto its class.
 *
 * Order matters: the explicit evidence (code, hint, HTTP status) is consulted
 * before the generic `upstream` bucket, and the old catch-all was wrong — every
 * unrecognised failure was reported as `network`, i.e. "check your connection",
 * for HTTP 400s and business errors that a retry cannot fix.
 */
declare function classifyDoubaoFailure(error: DoubaoUpstreamError): DoubaoErrorKind;
/**
 * Whether the host should retry this failure.
 *
 * Deliberately narrow. Re-sending a turn costs quota AND opens a server-side
 * thread, so only a failure that provably never produced an answer qualifies:
 * a transport error before any bytes, or a 5xx. A truncated stream is NOT
 * retryable here — the retry would be a fresh conversation that silently
 * abandons the half-received one, so the user is told instead.
 */
declare function isRetryableFailure(error: unknown): boolean;
/**
 * User-facing text per class.
 *
 * The slider wording matters: it is the one failure the user can actually fix,
 * and the only place they can fix it is the Doubao desktop client — retrying
 * from the Harness will never clear it.
 */
declare const DOUBAO_ERROR_HINTS: Readonly<Record<DoubaoErrorKind, string>>;
/**
 * Whether a text is Doubao's content-moderation notice rather than an answer.
 *
 * Deliberately narrow: a model that EXPLAINS the notice (a user asking
 * 「这句提示是什么意思」) quotes it inside a normal reply, and turning that reply
 * into an error would be worse than showing it. Both a head that names the
 * message as violating and the appeal hint are required, and the text must be
 * short — the real notice is one sentence.
 */
declare function isContentModerationNotice(text: string): boolean;
/** Build a user-facing message for a Doubao failure. */
/**
 * Whether a failure is the server's slider challenge itself.
 *
 * Excludes the local cooldown: a turn the plugin refused never reached the
 * network, so it has nothing to recover and must not look like a challenge.
 */
declare function isRiskChallengeFailure(error: unknown): boolean;
declare function describeDoubaoFailure(error: unknown): string;
/** Quick reachability probe that does not consume any inference quota. */
declare function probeAccount(credentials: DoubaoCredentials): Promise<{
  ok: boolean;
  detail: string;
}>;
/** Cheap identity reading used to label and de-duplicate accounts. */
interface DoubaoAccountIdentity {
  userId: string | null;
  nickname: string | null;
}
/**
 * Read the signed-in account's stable id and display name.
 *
 * Only ever called for a READ-ONLY identity check: it spends no inference
 * quota and changes nothing upstream. The user id is what lets the registry
 * merge a repeated sign-in of the same account instead of growing a duplicate
 * entry every time the user scans again.
 */
declare function fetchAccountIdentity(credentials: DoubaoCredentials, options?: {
  signal?: AbortSignal | undefined;
}): Promise<DoubaoAccountIdentity>;
//#endregion
export { invalidateRenewals as $, discoverDoubaoModels as $t, StreamCallbacks as A, unsealAccountSecrets as An, DOUBAO_DEFAULT_MODEL_ID as At, buildQueryUrl as B, DiscoveredDoubaoModel as Bt, DoubaoUsage as C, loadDoubaoCredentials as Cn, toolResultAsText as Ct, ProjectBinding as D, sealAccountSecrets as Dn, DEEP_THINK_ON as Dt, PROJECT_LIST_ENDPOINT as E, sealAccountSecret as En, DEEP_THINK_OFF as Et, applyTaskBookkeeping as F, DOUBAO_PROVIDER as Ft, consumeStream as G, DoubaoReasoningOption as Gt, classifyDoubaoFailure as H, DoubaoModelInfo as Ht, assembleReplyText as I, DOUBAO_PROVIDER_DISPLAY_NAME as It, deleteProject as J, SKILL_CARRIER_MODEL_ID as Jt, createBlockCollectState as K, DoubaoSkillName as Kt, buildChatBody as L, DOUBAO_REASONING_LEVELS as Lt, TOOL_LOCAL_COMPLETE_ENDPOINT as M, DOUBAO_IMAGE_MODEL_NAME as Mt, TOOL_LOCAL_UPLOAD_ENDPOINT as N, DOUBAO_MAX_TOKENS as Nt, QUOTA_ENDPOINT as O, setActiveCredentialProvider as On, DEFAULT_REASONING_LEVEL_ID as Ot, applyRenewals as P, DOUBAO_MODELS as Pt, fetchAccountIdentity as Q, TASK_SANDBOX_AUTH_ALLOW_ALL as Qt, buildGeneralTaskParam as R, DOUBAO_SKILLS as Rt, DoubaoUpstreamTelemetry as S, loadBrowserCredentials as Sn, taskWorkspaceOperationsToDshCalls as St, PROJECT_DELETE_ENDPOINT as T, saveBrowserCredentials as Tn, CREATION_BLOCK_TYPE as Tt, clearRiskCircuit as U, DoubaoModelRate as Ut, chat as V, DoubaoCatalogEntry as Vt, collectBlocks as W, DoubaoReasoningLevel as Wt, ensureProject as X, TASK_RUNTIME_CLOUD_VM as Xt, describeDoubaoFailure as Y, TASK_AGENT_MODE as Yt, extractModel as Z, TASK_RUNTIME_LOCAL_PC as Zt, DoubaoImageAttachment as _, clearCredentialCache as _n, InboundTool as _t, CHAT_ENDPOINT as a, isKnownModelId as an, isTaskBookkeeping as at, DoubaoUpstreamError as b, hasQuarantinedBrowserCredentials as bn, dedupeCalls as bt, DEFAULT_BOT_ID as c, needDeepThinkValue as cn, remainingRiskCooldown as ct, DoubaoAccountIdentity as d, supportsReasoning as dn, streamChat as dt, doubaoCatalogEntries as en, isContentModerationNotice as et, DoubaoBrowserFingerprint as f, CORE_AUTH_COOKIE_NAMES as fn, taskModeEnabled as ft, DoubaoImage as g, clearBrowserCredentials as gn, EmulatedToolCall as gt, DoubaoErrorKind as h, REQUIRED_COOKIE_NAMES as hn, withImagePrefix as ht, BlockCollectState as i, inputSkillOf as in, isRiskChallengeFailure as it, TOOL_LOCAL_ACK_ENDPOINT as j, DOUBAO_IMAGE_MODEL_ID as jt, RUNTIME_VERSION as k, unsealAccountSecret as kn, DOUBAO_CONTEXT_WINDOW as kt, DOUBAO_ERROR_HINTS as l, reasoningLevelOf as ln, riskCircuitRemainingMs as lt, DoubaoContextWindowUsage as m, DoubaoCredentials as mn, unsupportedLocalTaskResult as mt, ACTION_BAR_BRIEF_LIST_ENDPOINT as n, findDoubaoModel as nn, isProjectRejectedFailure as nt, CLIENT_PARAMS as o, isTaskModel as on, listProjects as ot, DoubaoChatResult as p, CREDENTIAL_TTL_MS as pn, taskWorkspaceOf as pt, createProject as q, NO_THINKING_MODEL_IDS as qt, BREAK_STREAM_ENDPOINT as r, findReasoningLevel as rn, isRetryableFailure as rt, ChatRequestOptions as s, levelIdOf as sn, probeAccount as st, ACCOUNT_ENDPOINT as t, enabledModelsOf as tn, isInvalidParamFailure as tt, DOUBAO_VERSION as u, supportsImageInput as un, stopGeneration as ut, DoubaoMessage as v, clearQuarantinedBrowserCredentials as vn, TOOL_FENCE_LANGUAGE as vt, PROJECT_CREATE_ENDPOINT as w, restoreBrowserCredentials as wn, CHAT_AGENT_MODE as wt, DoubaoUpstreamErrorMeta as x, invalidateCredentialCache as xn, parseToolCalls as xt, DoubaoProjectSummary as y, hasBrowserCredentials as yn, buildToolContract as yt, buildHeaders as z, DOUBAO_UNAVAILABLE_MODELS as zt };