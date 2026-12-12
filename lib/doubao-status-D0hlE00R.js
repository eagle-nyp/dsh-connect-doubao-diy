import { $ as loadAccountCredentials, A as peekModels, An as clearCredentialCache, Cn as terminateBrowser, D as isDiscoveredTaskModel, E as invalidateDiscovery, F as fetchQuota, Ft as classifyDoubaoFailure, G as accountCandidates, Gn as describeProfileLocation, I as findWindow, In as loadDoubaoCredentials, J as exportAccounts, Jn as homeDir, Jt as isInvalidParamFailure, K as activeAccountId, Kt as invalidateRenewals, Mt as buildHeaders, Or as isTaskModel, Pn as invalidateCredentialCache, Pt as chat, Q as listAccounts, R as invalidateQuotaCache, Rn as saveBrowserCredentials, Sn as readBrowserFingerprint, Sr as doubaoCatalogEntries, Ut as ensureProject, V as peekQuota, W as remainingTotal, Xt as isRetryableFailure, Y as importAccounts, Yt as isProjectRejectedFailure, Z as invalidateAccountCredentialCache, at as setAccountPool, ct as listActivities, et as prefetchAccountCredentials, fn as parseToolCalls, gn as browserRelayEnabled, hn as browserRelayAvailable, it as revokeActiveAccountSession, k as menuMode, kt as assembleReplyText, lr as DOUBAO_MODELS, lt as recordActivity, mn as toolResultAsText, nt as removeAccount, or as DOUBAO_IMAGE_MODEL_ID, ot as setActiveAccount, q as autoSwitchEnabled, rn as stopGeneration, rt as renameAccount, st as clearActivities, tn as remainingRiskCooldown, tt as registerLoggedInAccount, un as buildToolContract, vn as uploadImagesViaPage, vt as DoubaoUpstreamError, wr as findDoubaoModel, xn as findBrowser, yn as browserLogin, z as millisUntilReset } from "./doubao-store-Cj6zcPC3.js";
import { appendFileSync, chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as setTimeout$1 } from "node:timers/promises";
//#region src/doubao-http-response.ts
const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 3e5;
var DoubaoRequestTimeoutError = class extends Error {
	constructor(idleMs) {
		super(`豆包 ${Math.round(idleMs / 1e3)} 秒内没有返回任何数据，已中止本次请求。`);
		this.name = "DoubaoRequestTimeoutError";
	}
};
/** Stop upstream work when the client leaves or generation goes idle. */
function createRequestLifecycle(res, options = {}) {
	const idleMs = options.idleMs ?? 3e5;
	const abort = new AbortController();
	let gone = false;
	let released = false;
	let timer;
	const disarm = () => {
		clearTimeout(timer);
		timer = void 0;
	};
	const abortUpstream = (reason = /* @__PURE__ */ new Error("豆包上游请求已中止。")) => {
		disarm();
		abort.abort(reason);
	};
	const onActivity = () => {
		if (released || abort.signal.aborted) return;
		disarm();
		timer = setTimeout(() => abortUpstream(new DoubaoRequestTimeoutError(idleMs)), idleMs);
		timer.unref?.();
	};
	const release = () => {
		released = true;
		disarm();
		res.off("close", onClose);
		res.off("finish", release);
	};
	const onClose = () => {
		if (!res.writableEnded) {
			gone = true;
			abort.abort();
		}
		release();
	};
	if (res.destroyed || res.writableEnded) onClose();
	else {
		res.once("close", onClose);
		res.once("finish", release);
		onActivity();
	}
	return {
		signal: abort.signal,
		onActivity,
		clientGone: () => gone,
		release,
		abortUpstream
	};
}
/** A client this far behind is not coming back; fail the turn instead of buffering. */
const SSE_MAX_QUEUED_BYTES = 4194304;
/** Silence after which the client gets a comment line to chew on. */
const SSE_HEARTBEAT_MS = 15e3;
function createStreamSink(res, options = {}) {
	const heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_MS;
	const maxQueuedBytes = options.maxQueuedBytes ?? SSE_MAX_QUEUED_BYTES;
	let blocked = false;
	let queued = [];
	let queuedBytes = 0;
	let flushScheduled = false;
	let disposed = false;
	let lastWriteAt = Date.now();
	const usable = () => !disposed && !res.writableEnded && !res.destroyed;
	const clearQueue = () => {
		queued = [];
		queuedBytes = 0;
	};
	/**
	* Hand the whole pending batch to the socket as ONE write.
	*
	* WHY. A read from Doubao routinely carries dozens of frames, and each of
	* them used to be its own `res.write()`. Measured on a loopback socket: 5 000
	* SSE chunks cost 36–54 ms written one by one and 2.6–3.3 ms written as a
	* batch — every write pays a syscall plus a chunked-encoding frame, and the
	* client receives the same bytes either way (SSE delimits with `data:` blocks,
	* not with transport chunks).
	*
	* `res.write` returning false does NOT mean the bytes were lost: they are in
	* Node's socket buffer, and the only consequence is that we must stop writing
	* until `drain`.
	*/
	const pumpNow = (force = false) => {
		if (queuedBytes === 0) return;
		if (!usable()) {
			clearQueue();
			return;
		}
		if (blocked && !force) return;
		const batch = queued;
		queued = [];
		queuedBytes = 0;
		lastWriteAt = Date.now();
		if (!res.write(batch.join(""))) blocked = true;
	};
	/** Coalesce every write made in this tick into one socket write. */
	const scheduleFlush = () => {
		if (flushScheduled) return;
		flushScheduled = true;
		queueMicrotask(() => {
			flushScheduled = false;
			pumpNow();
		});
	};
	const flush = () => {
		flushScheduled = false;
		pumpNow(true);
	};
	const write = (text) => {
		if (!usable() || text === "") return;
		lastWriteAt = Date.now();
		if (!blocked && queuedBytes === 0 && !flushScheduled) {
			if (!res.write(text)) blocked = true;
			scheduleFlush();
			return;
		}
		const bytes = Buffer.byteLength(text);
		if (queuedBytes + bytes > maxQueuedBytes) {
			clearQueue();
			options.onOverflow?.(/* @__PURE__ */ new Error(`客户端读取过慢，已中止本轮：未发送的缓冲超过 ${Math.round(maxQueuedBytes / 1048576)} MB。`));
			return;
		}
		queued.push(text);
		queuedBytes += bytes;
		if (!blocked) scheduleFlush();
	};
	const onDrain = () => {
		blocked = false;
		pumpNow();
	};
	res.on("drain", onDrain);
	const timer = heartbeatMs > 0 ? setInterval(() => {
		if (!usable() || blocked) return;
		if (Date.now() - lastWriteAt < heartbeatMs) return;
		lastWriteAt = Date.now();
		if (res.write(": keepalive\n\n")) return;
		blocked = true;
	}, Math.max(500, Math.floor(heartbeatMs / 2))) : void 0;
	timer?.unref?.();
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		clearInterval(timer);
		res.off("drain", onDrain);
		res.off("finish", dispose);
		res.off("close", dispose);
		clearQueue();
	};
	res.once("finish", dispose);
	res.once("close", dispose);
	return {
		write,
		beat: () => {
			if (!blocked) write(": keepalive\n\n");
		},
		flush,
		dispose
	};
}
//#endregion
//#region src/vision-trace.ts
/** Bounded stage metadata only. Never include attachment data, prompts or credentials. */
function createVisionTrace() {
	const started = Date.now();
	return (stage, value) => {
		if (process.env.DSH_DOUBAO_VISION_TRACE === "0") return;
		try {
			const path = join(homeDir(), ".dsh", "doubao-vision.log");
			const line = JSON.stringify({
				started,
				ms: Date.now() - started,
				stage,
				value
			}) + "\n";
			if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= 131072) writeFileSync(path, line);
			else appendFileSync(path, line, { mode: 384 });
		} catch {}
	};
}
//#endregion
//#region src/doubao-session.ts
/**
* Conversation continuity.
*
* WHY. Until now every turn re-flattened the whole transcript into one prompt and
* sent it as a brand-new conversation. That is stateless and honest, but it
* degrades long chats: role prefixes blur into prose, and the server's own
* context handling (memory, attachments, per-conversation state) never applies.
*
* Doubao expects the opposite: the client sends ONE new message plus the
* `conversation_id` it got back on the previous turn. This module decides when a
* request is a continuation of the previous one and what delta to send.
*
* HOW A SESSION IS RECOGNISED. The Harness is stateless — it hands over the full
* transcript every time — so continuity has to be inferred. The rule: two
* requests belong to one conversation when the FIRST message is identical and
* the transcript has GROWN. That is exactly the shape of "the same chat, one
* more turn". A fresh conversation reuses the same opening only if the user
* literally starts a new chat with the same first message, in which case the
* server-side conversation is a harmless extra (and is dropped on TTL).
*
* This is a heuristic, so it is deliberately conservative: any doubt (different
* opening, same length, shorter transcript) starts a NEW conversation, which is
* the behaviour this plugin had before and is never worse than a wrong reuse.
*
* @module dsh-connect-doubao-diy/session
*/
/**
* A conversation nobody has touched for this long is dropped.
*
* Deliberately long: Doubao threads on the account live for weeks, and every
* dropped id makes the next turn open a NEW conversation — re-uploading the
* whole transcript instead of sending the delta, which is exactly what costs
* quota. A stale id is safe to keep because a continuation the server rejects
* (710020202) is re-issued as a fresh conversation within the same turn (see
* the shim), so expiry only needs to bound staleness, not to prevent loops.
*/
const SESSION_TTL_MS = 6048e5;
/** File the bindings are persisted to, under the plugin's own data dir. */
const SESSION_BINDINGS_FILENAME = "doubao-conversation-bindings.json";
/** Absolute path of the persisted bindings file. */
function conversationBindingsPath() {
	return join(homeDir(), ".dsh", SESSION_BINDINGS_FILENAME);
}
/** Refuse a bindings file larger than this; it is a lookup table, not a log. */
const MAX_BINDINGS_FILE_BYTES = 2e6;
/** A transcript prefix hash: roles and text only, never stored content. */
function prefixHashOf(messages, count) {
	if (!Array.isArray(messages) || count <= 0) return void 0;
	const hash = createHash("sha256");
	const end = Math.min(count, messages.length);
	for (let index = 0; index < end; index += 1) {
		const message = messages[index];
		const text = typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
		hash.update(`${message?.role ?? ""}\u0000${text}\u0000`);
	}
	return hash.digest("hex");
}
/**
* Stable key for a transcript's opening HUMAN turn.
*
* Keyed on the first `user` message rather than `messages[0]`: the Harness
* usually opens with a system prompt that is IDENTICAL across unrelated chats,
* so keying on it would collapse every conversation into one entry — and the
* next turn would be appended to a stranger's thread.
*
* Hashed rather than stored: the key outlives a single request, and user text
* has no business being held there.
*/
function sessionKeyOf(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return void 0;
	const opening = messages.find((message) => message?.role === "user") ?? messages[0];
	const text = typeof opening?.content === "string" ? opening.content : JSON.stringify(opening?.content ?? "");
	if (!text) return void 0;
	return createHash("sha256").update(`${opening?.role ?? "user"}\u0000${text}`).digest("hex").slice(0, 32);
}
/**
* Whether this request continues the remembered conversation.
*
* Requires a stored conversation id AND a strictly longer transcript. Equal
* length is a RE-RUN of the same turn (a retry, or a regeneration), which must
* not be appended to the server-side conversation as if it were new.
*/
function isContinuation(messages, state) {
	if (state === void 0) return false;
	if (!Array.isArray(messages)) return false;
	return messages.length > state.messageCount;
}
/**
* The messages a continuation must actually send.
*
* Everything before `messageCount` is already on the server. Slicing from the
* INTENDED index to the end also covers the case where the Harness resent an
* extra prior message.
*/
function continuationDelta(messages, state) {
	const from = Math.min(Math.max(state.messageCount, 0), messages.length);
	return messages.slice(from);
}
/** Bounded, TTL'd store of conversation ids. */
var ConversationStore = class {
	ttlMs;
	maxEntries;
	filePath;
	entries = /* @__PURE__ */ new Map();
	persistTimer;
	persistFailed = false;
	constructor(ttlMs = SESSION_TTL_MS, maxEntries = 256, filePath = void 0) {
		this.ttlMs = ttlMs;
		this.maxEntries = maxEntries;
		this.filePath = filePath;
		this.load();
	}
	/**
	* Get a binding, dropping it when the transcript prefix no longer matches.
	*
	* `messages` is optional so the in-memory unit tests keep their old shape;
	* the shim always passes it, which is what makes a persisted binding safe to
	* reuse after a restart.
	*/
	get(key, now = Date.now(), messages) {
		if (key === void 0) return void 0;
		const state = this.entries.get(key);
		if (state === void 0) return void 0;
		if (now - state.at > this.ttlMs) {
			this.entries.delete(key);
			this.persistSoon();
			return;
		}
		if (state.prefixHash !== void 0 && state.hashedCount !== void 0 && Array.isArray(messages)) {
			if (messages.length < state.hashedCount || prefixHashOf(messages, state.hashedCount) !== state.prefixHash) {
				this.entries.delete(key);
				this.persistSoon();
				return;
			}
		}
		return state;
	}
	remember(key, conversationId, messageCount, now = Date.now(), messages) {
		if (key === void 0 || conversationId === "") return;
		const hashedCount = Array.isArray(messages) ? Math.min(Math.max(messageCount, 0), messages.length) : 0;
		const prefixHash = hashedCount > 0 ? prefixHashOf(messages, hashedCount) : void 0;
		this.entries.delete(key);
		this.entries.set(key, {
			conversationId,
			messageCount,
			at: now,
			...prefixHash !== void 0 && hashedCount > 0 ? {
				prefixHash,
				hashedCount
			} : {}
		});
		if (this.entries.size > this.maxEntries) for (const oldest of this.entries.keys()) {
			this.entries.delete(oldest);
			if (this.entries.size <= this.maxEntries) break;
		}
		this.persistSoon();
	}
	forget(key) {
		if (key === void 0) return;
		if (this.entries.delete(key)) this.persistSoon();
	}
	get size() {
		return this.entries.size;
	}
	/** Write any pending change now. Safe to call when nothing is dirty. */
	flush() {
		if (this.persistTimer !== void 0) {
			clearTimeout(this.persistTimer);
			this.persistTimer = void 0;
		}
		this.persist();
	}
	/** Debounced write: a turn updates one entry, and chat must not wait on disk. */
	persistSoon() {
		if (this.filePath === void 0 || this.persistTimer !== void 0) return;
		this.persistTimer = setTimeout(() => {
			this.persistTimer = void 0;
			this.persist();
		}, 250);
		this.persistTimer.unref?.();
	}
	persist() {
		if (this.filePath === void 0) return;
		try {
			const bindings = [...this.entries.entries()].map(([key, state]) => ({
				key,
				conversationId: state.conversationId,
				messageCount: state.messageCount,
				at: state.at,
				...state.prefixHash !== void 0 ? { prefixHash: state.prefixHash } : {},
				...state.hashedCount !== void 0 ? { hashedCount: state.hashedCount } : {}
			}));
			const path = this.filePath;
			mkdirSync(dirname(path), { recursive: true });
			const tmp = `${path}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify({
				version: 1,
				bindings
			}, null, 2)}\n`, {
				encoding: "utf8",
				mode: 384
			});
			renameSync(tmp, path);
			this.persistFailed = false;
		} catch (error) {
			try {
				rmSync(`${this.filePath}.${process.pid}.tmp`, { force: true });
			} catch {}
			if (!this.persistFailed) {
				this.persistFailed = true;
				process.stderr.write(`[sessions] bindings not persisted: ${error.message}\n`);
			}
		}
	}
	/**
	* Load bindings saved by an earlier host process.
	*
	* A missing file is normal (first run). A corrupt or oversized one is
	* DISCARDED rather than fatal: continuity is an optimisation, and refusing to
	* start would trade a duplicate cloud conversation for a dead plugin.
	*/
	load() {
		const path = this.filePath;
		if (path === void 0 || !existsSync(path)) return;
		try {
			if (statSync(path).size > MAX_BINDINGS_FILE_BYTES) throw new Error("bindings file exceeds the size cap");
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			if (parsed.version !== 1 || !Array.isArray(parsed.bindings)) throw new Error("unexpected bindings shape");
			const now = Date.now();
			for (const raw of parsed.bindings.slice(0, this.maxEntries)) {
				if (raw === null || typeof raw !== "object") continue;
				const row = raw;
				const key = row.key;
				const conversationId = row.conversationId;
				const messageCount = row.messageCount;
				const at = row.at;
				if (typeof key !== "string" || !/^[a-f0-9]{32}$/.test(key)) continue;
				if (typeof conversationId !== "string" || conversationId === "" || conversationId.length > 256) continue;
				if (typeof messageCount !== "number" || !Number.isSafeInteger(messageCount) || messageCount < 0) continue;
				if (typeof at !== "number" || !Number.isFinite(at) || now - at > this.ttlMs) continue;
				const prefixHash = row.prefixHash;
				const hashedCount = row.hashedCount;
				const validHash = typeof prefixHash === "string" && /^[a-f0-9]{64}$/.test(prefixHash) && typeof hashedCount === "number" && Number.isSafeInteger(hashedCount) && hashedCount >= 0 && hashedCount <= messageCount;
				this.entries.set(key, {
					conversationId,
					messageCount,
					at,
					...validHash ? {
						prefixHash,
						hashedCount
					} : {}
				});
			}
		} catch (error) {
			this.entries.clear();
			process.stderr.write(`[sessions] bindings discarded: ${error.message}\n`);
		}
	}
};
//#endregion
//#region src/doubao-rotation.ts
const NEVER = {
	rotate: false,
	cooldown: false,
	persist: false
};
/**
* What a failure means for the account it happened on.
*
* `rate_limited` rotates but does NOT persist: a slider challenge is usually
* about one account's recent traffic, so serving this turn elsewhere is right
* while silently migrating the user's default account is not.
*/
function rotationFor(kind) {
	switch (kind) {
		case "quota_exhausted": return {
			rotate: true,
			cooldown: true,
			persist: true
		};
		case "session_dead": return {
			rotate: true,
			cooldown: true,
			persist: true
		};
		case "rate_limited": return {
			rotate: true,
			cooldown: true,
			persist: false
		};
		default: return NEVER;
	}
}
/** How long a failed account stays out of the rotation. */
const ACCOUNT_COOLDOWN_MS = 6e4;
const cooling = /* @__PURE__ */ new Map();
/** Mark an account that just failed. A no-op for failures that say nothing about the account. */
function markAccountUnhealthy(id, kind, now = Date.now()) {
	if (!rotationFor(kind).cooldown) return;
	if (cooling.size >= 256 && !cooling.has(id)) {
		const oldest = cooling.keys().next().value;
		if (oldest !== void 0) cooling.delete(oldest);
	}
	cooling.set(id, now + ACCOUNT_COOLDOWN_MS);
}
/** Whether an account is still inside its cooldown window. */
function isAccountCooling(id, now = Date.now()) {
	const until = cooling.get(id);
	if (until === void 0) return false;
	if (now >= until) {
		cooling.delete(id);
		return false;
	}
	return true;
}
/** Forget an account's cooldown — a successful turn is proof it works. */
function clearAccountCooldown(id) {
	if (id !== void 0) cooling.delete(id);
}
/**
* Pick the account a turn should start on.
*
* Cooling is a PREFERENCE, not a gate. A pool of one has nothing to route
* around, and refusing the turn outright would turn a transient risk challenge
* into sixty seconds of "豆包 is broken" — while the purpose-built mechanisms
* for those failures (the quota gate, the risk circuit, session revocation) are
* already further down this path and know more than a timestamp does.
*
* So: prefer a healthy member, and fall back to the roster head when every
* candidate is cooling. `allCooling` is reported rather than swallowed so the
* caller can say so in its diagnostics instead of looking like it forgot.
*/
function preferAccount(roster, isCooling = isAccountCooling) {
	const head = roster[0];
	if (head === void 0) return void 0;
	const healthy = roster.find((entry) => !isCooling(entry.id));
	return healthy === void 0 ? {
		account: head,
		allCooling: true
	} : {
		account: healthy,
		allCooling: false
	};
}
/**
* Walk past the account that just failed and return the next usable member.
*
* Ordered from the failed account rather than from the head of the roster so a
* retry never lands back on an account already tried this turn. Cooling members
* are skipped: retrying a just-failed account is how a failover turns into a
* loop.
*/
function nextAccountCandidate(roster, currentId, isCooling = isAccountCooling) {
	const index = roster.findIndex((entry) => entry.id === currentId);
	return (index < 0 ? roster : [...roster.slice(index + 1), ...roster.slice(0, index)]).find((entry) => entry.credentials.ok && !isCooling(entry.id));
}
/**
* Largest inbound JSON body the shim may accept without rejecting a declared
* multimodal turn before its decoder runs. Base64 needs 4 * ceil(bytes / 3)
* characters per image; the extra 4 MiB preserves the existing text allowance
* and 64 KiB covers data-URL headers and JSON framing.
*/
const MAX_INBOUND_BODY_BYTES = 4194304 + 24 * Math.ceil(10485760 / 3) + 65536;
const FORMAT_OF_MIME = {
	"image/png": "png",
	"image/jpeg": "jpeg",
	"image/jpg": "jpeg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/bmp": "bmp"
};
/**
* Decode a `data:` URL into bytes.
*
* pi-ai hands images over inline as base64 data URLs, so there is no file path
* to read and no network fetch to make. An http(s) URL is refused rather than
* fetched: the shim would be pulling an arbitrary remote resource on behalf of
* a page, and Doubao only ever needed the bytes.
*/
function decodeImageUrl(url) {
	if (!url.startsWith("data:")) return void 0;
	const comma = url.indexOf(",");
	if (comma === -1) return void 0;
	const header = url.slice(5, comma);
	if (!header.includes("base64")) return void 0;
	const mime = header.split(";")[0] || "image/png";
	const format = FORMAT_OF_MIME[mime];
	if (format === void 0) return void 0;
	let bytes;
	try {
		bytes = Buffer.from(url.slice(comma + 1), "base64");
	} catch {
		return;
	}
	if (bytes.length === 0 || bytes.length > 10485760) return void 0;
	return {
		bytes,
		format,
		mime
	};
}
/**
* Every image carried by one message's content.
*
* Accepts BOTH shapes pi-ai produces, because which one arrives depends on the
* provider route rather than on this plugin: `{type:'image', image:'data:…'}`
* and `{type:'image', source:{type:'base64', media_type, data}}`.
*/
function imagesOfContent(content) {
	if (!Array.isArray(content)) return [];
	const found = [];
	for (const part of content) {
		if (part === null || typeof part !== "object") continue;
		const record = part;
		if (record.type !== "image" && record.type !== "image_url" && record.type !== "input_image") continue;
		const candidates = [];
		if (typeof record.image === "string") candidates.push(record.image);
		if (typeof record.url === "string") candidates.push(record.url);
		const imageUrl = record.image_url;
		if (typeof imageUrl === "string") candidates.push(imageUrl);
		else if (imageUrl !== null && typeof imageUrl === "object") {
			const nested = imageUrl.url;
			if (typeof nested === "string") candidates.push(nested);
		}
		const source = record.source;
		if (source !== null && typeof source === "object") {
			const s = source;
			if (s.type === "base64" && typeof s.data === "string") {
				const mime = typeof s.media_type === "string" ? s.media_type : "image/png";
				const format = FORMAT_OF_MIME[mime];
				if (format !== void 0) {
					const bytes = Buffer.from(s.data, "base64");
					if (bytes.length > 0 && bytes.length <= 10485760) found.push({
						bytes,
						format,
						mime
					});
					continue;
				}
			}
			if (typeof s.url === "string") candidates.push(s.url);
		}
		for (const candidate of candidates) {
			if (typeof candidate !== "string") continue;
			const decoded = decodeImageUrl(candidate);
			if (decoded !== void 0) {
				found.push(decoded);
				break;
			}
		}
	}
	return found.slice(0, 6);
}
/**
* The images of the NEWEST user message only.
*
* Older turns' images are not re-uploaded. Doubao keeps them in the thread when
* the same conversation continues, and on a fresh conversation they would be
* stale context the model was never asked about — either way re-sending them
* costs an upload per turn for no answer.
*/
function lastUserImages(messages) {
	if (!Array.isArray(messages)) return [];
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i];
		if (message?.role === "assistant" || message?.role === "tool") return [];
		if (message?.role !== "user") continue;
		const images = imagesOfContent(message.content);
		if (images.length) return images;
		const content = message.content;
		const text = typeof content === "string" ? content.trim() : Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string" ? content[0].text.trim() : "";
		if (text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>")) continue;
		if (/^Time sampled while preparing turn \d+, step \d+: /.test(text) && text.includes("Elapsed since the preceding model-visible message:")) continue;
		return [];
	}
	return [];
}
/** Why a turn with images cannot be served, in the user's words. */
const IMAGE_UPLOAD_UNAVAILABLE = "图片输入需要官方浏览器通道：请先运行一次插件里的「打开官方页面」或保持 relay 可用，然后重试。";
/**
* Upload every image of this turn and return the attachment references.
*
* Serialised by design: the page has one composer and one uploader, so two
* concurrent drops would race for it. The relay already funnels turns the same
* way, and an upload is far cheaper than a turn.
*/
async function uploadInboundImages(images, options = {}) {
	if (images.length === 0) return [];
	if (!browserRelayAvailable()) throw new Error(IMAGE_UPLOAD_UNAVAILABLE);
	return (await uploadImagesViaPage(images.map((image) => ({
		bytes: image.bytes,
		extension: image.format
	})), options)).map((upload, index) => {
		const image = images[index];
		return {
			uri: upload.uri,
			name: `image.${image.format}`,
			format: image.format
		};
	});
}
//#endregion
//#region src/doubao-tokens.ts
/**
* Deterministic token estimation and OpenAI-compatible usage accounting for
* Doubao shim responses.
*
* WHY ESTIMATED ON-SHIM. Doubao's `/chat/completion` endpoint emits optional
* server-side `context_window_usage` snapshots inside `Agent-GeneralTask` turns
* (covering Doubao's own hidden workspace prompt + built-in tool schemas), but
* does not report per-request OpenAI `prompt_tokens` / `completion_tokens` or
* plain-chat token counts.
*
* Computing OpenAI `usage` from DSH's actual inbound `messages` / `tools` and
* the streamed `reasoning` + `text` + emulated `tool_calls` ensures:
*
*   1. DSH's native `tokenUsage`, `contextPressure`, `ContextMeter`,
*      `UsagePill`, `sessionStats`, `ActivityPill`, and `StatsView` populate
*      reliably across all Doubao models (chat, deep-think, task 2.1, image);
*   2. CJK text (~1 tok/char) and ASCII code/prose (~3.7 chars/tok) are priced
*      realistically while mathematically staying >= DSH's 4-chars/token floor
*      (`@deepseek-ai/dsh-token-meter`), so `TokenMeter.measure()` accepts the
*      reported `usage` instead of falling back to heuristic mode;
*   3. Server-side `conversation_id` continuations surface the already-uploaded
*      transcript prefix honestly as `prompt_tokens_details.cached_tokens`.
*
* @module dsh-connect-doubao-diy/tokens
*/
const MESSAGE_OVERHEAD_TOKENS = 4;
const REPLY_PRIMING_TOKENS = 2;
const IMAGE_PART_TOKENS = 256;
const TOOLS_OVERHEAD_TOKENS = 4;
function isCjkOrFullwidth(code) {
	return code >= 11904 && code <= 12543 || code >= 13312 && code <= 19903 || code >= 19968 && code <= 40959 || code >= 44032 && code <= 55215 || code >= 63744 && code <= 64255 || code >= 65280 && code <= 65519;
}
function isAsciiWordChar(code) {
	return code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95;
}
/**
* Single-pass O(n) token count estimator tuned for mixed Chinese/English/code.
*
* Every code-unit weight is >= 0.25, guaranteeing `estimateTextTokens(s) >=
* Math.ceil(s.length / 4)` for any non-empty string.
*/
function countTextTokens(text) {
	let score = 0;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 55296 && code <= 56319 && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 56320 && next <= 57343) {
				score += 2;
				i += 1;
				continue;
			}
		}
		if (code <= 32) score += .25;
		else if (isAsciiWordChar(code)) score += .27;
		else if (isCjkOrFullwidth(code)) score += 1;
		else if (code < 128) score += .6;
		else score += .75;
	}
	return Math.max(1, Math.ceil(score));
}
/**
* Results for long strings, keyed by a digest of the text itself.
*
* WHY. Every turn prices the WHOLE inbound transcript, and the Harness resends
* it verbatim: on a long agent session that is hundreds of kilobytes re-scanned
* by a JavaScript char loop on every request — tens of milliseconds of the
* event loop that no other request can use. The content is identical between
* turns except for the tail, so the count is cacheable.
*
* The key is a SHA-1 of the text rather than the text itself: hashing is native
* (an order of magnitude faster than the loop) and the cache then holds 40-byte
* keys instead of megabyte strings. SHA-1 is used purely as a fingerprint here
* — a collision would mis-price one message, the adversarial case for a hash
* choice that a token estimate does not present.
*
* Short strings skip the cache: the digest costs more than the count, and they
* are re-read a handful of code units at a time.
*/
const TEXT_COUNT_CACHE_MAX = 4096;
const TEXT_COUNT_CACHE_MIN_LENGTH = 256;
const textCountCache = /* @__PURE__ */ new Map();
/** Visible for tests and for a future /stats counter; not part of the pricing path. */
function tokenEstimateCacheSize() {
	return textCountCache.size;
}
/** Drop cached counts. Only needed by tests that pin exact cache behaviour. */
function clearTokenEstimateCache() {
	textCountCache.clear();
}
/**
* Count tokens for a string, reusing a digest-keyed result for long inputs.
*
* The returned number is identical to `countTextTokens(text)`: the cache sits
* in front of the loop and never changes the answer.
*/
function estimateTextTokens(text) {
	if (text.length === 0) return 0;
	if (text.length < TEXT_COUNT_CACHE_MIN_LENGTH) return countTextTokens(text);
	const key = createHash("sha1").update(text).digest("base64url");
	const cached = textCountCache.get(key);
	if (cached !== void 0) {
		textCountCache.delete(key);
		textCountCache.set(key, cached);
		return cached;
	}
	const value = countTextTokens(text);
	textCountCache.set(key, value);
	while (textCountCache.size > TEXT_COUNT_CACHE_MAX) {
		const oldest = textCountCache.keys().next().value;
		if (oldest === void 0) break;
		textCountCache.delete(oldest);
	}
	return value;
}
/** Estimate tokens for an inbound OpenAI message `content` field. */
function estimateContentTokens(content) {
	if (typeof content === "string") return estimateTextTokens(content);
	if (content === null || content === void 0) return 0;
	if (Array.isArray(content)) {
		let tokens = 0;
		for (const part of content) {
			if (part === null || part === void 0) continue;
			if (typeof part === "string") {
				tokens += estimateTextTokens(part) + 2;
				continue;
			}
			if (typeof part === "object") {
				const record = part;
				if (record.type === "image_url" || record.type === "image") {
					tokens += IMAGE_PART_TOKENS;
					continue;
				}
				if (typeof record.text === "string") {
					tokens += estimateTextTokens(record.text) + 2;
					continue;
				}
			}
			tokens += estimateTextTokens(JSON.stringify(part));
		}
		return tokens;
	}
	return estimateTextTokens(JSON.stringify(content));
}
/** Estimate tokens for one OpenAI chat message including role & tool calls. */
function estimateMessageTokens(message) {
	let tokens = MESSAGE_OVERHEAD_TOKENS + estimateContentTokens(message.content);
	if (typeof message.name === "string" && message.name !== "") tokens += estimateTextTokens(message.name) + 1;
	if (typeof message.tool_call_id === "string" && message.tool_call_id !== "") tokens += estimateTextTokens(message.tool_call_id) + 1;
	if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls) {
		const fnName = call.function?.name ?? "";
		const rawArgs = call.function?.arguments;
		const fnArgs = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? "");
		tokens += 4 + estimateTextTokens(fnName) + estimateTextTokens(fnArgs);
	}
	return tokens;
}
/** Estimate tokens consumed by tool definitions or their emulated prompt block. */
function estimateToolsTokens(tools, emulatedContractText) {
	const schemaTokens = !Array.isArray(tools) || tools.length === 0 ? 0 : estimateTextTokens(JSON.stringify(tools)) + TOOLS_OVERHEAD_TOKENS;
	const contractTokens = emulatedContractText !== void 0 && emulatedContractText !== "" ? estimateTextTokens(emulatedContractText) + TOOLS_OVERHEAD_TOKENS : 0;
	return Math.max(schemaTokens, contractTokens);
}
/** Build full usage metrics + OpenAI wire `usage` payload for one chat completion. */
function resolveChatUsage(input) {
	const messages = Array.isArray(input.messages) ? input.messages : [];
	let messagesTokens = 0;
	let prefixTokens = 0;
	const cachedPrefix = input.cachedPrefixMessages ?? 0;
	const useCachedPrefix = cachedPrefix > 0 && cachedPrefix < messages.length;
	for (let i = 0; i < messages.length; i += 1) {
		const msgTokens = estimateMessageTokens(messages[i] ?? {});
		messagesTokens += msgTokens;
		if (useCachedPrefix && i < cachedPrefix) prefixTokens += msgTokens;
	}
	const toolsTokens = estimateToolsTokens(input.tools, input.emulatedContractText);
	const promptTokens = messagesTokens + toolsTokens + (messages.length > 0 ? REPLY_PRIMING_TOKENS : 0);
	const cachedInputTokens = useCachedPrefix ? Math.min(prefixTokens, Math.max(0, promptTokens - MESSAGE_OVERHEAD_TOKENS)) : 0;
	const uncachedInputTokens = Math.max(0, promptTokens - cachedInputTokens);
	const reasoningTokens = input.reasoningText !== void 0 && input.reasoningText !== "" ? estimateTextTokens(input.reasoningText) : 0;
	const answerTokens = input.answerText !== "" ? estimateTextTokens(input.answerText) : 0;
	let toolCallTokens = 0;
	if (Array.isArray(input.toolCalls)) for (const call of input.toolCalls) toolCallTokens += 4 + estimateTextTokens(call.name) + estimateTextTokens(call.arguments);
	const completionTokens = reasoningTokens + answerTokens + toolCallTokens;
	const totalTokens = promptTokens + completionTokens;
	const openai = {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: totalTokens,
		...cachedInputTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedInputTokens } } : {},
		...reasoningTokens > 0 ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {}
	};
	return {
		promptTokens,
		uncachedInputTokens,
		cachedInputTokens,
		completionTokens,
		reasoningTokens,
		answerTokens,
		toolCallTokens,
		totalTokens,
		openai
	};
}
//#endregion
//#region src/doubao-prompt.ts
const TURN_SEPARATOR = "\n\n";
/** Text blocks enter the prompt. Image blocks are uploaded separately. */
function flattenContent(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const block of content) {
		if (typeof block === "string") {
			parts.push(block);
			continue;
		}
		if (block && typeof block === "object") {
			const record = block;
			if (typeof record.text === "string") parts.push(record.text);
			else if (typeof record.content === "string") parts.push(record.content);
		}
	}
	return parts.join("\n");
}
/**
* Whether this turn targets the image alias.
*
* DSH may spell the model id with a provider prefix (`doubao/image-gen`) or in
* another case; a missed match silently falls back to the full agent prompt,
* which is how framework text ended up drawn into the picture.
*/
function isImageModel(model) {
	if (typeof model !== "string" || model === "") return false;
	return (model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model).trim().toLowerCase() === DOUBAO_IMAGE_MODEL_ID;
}
/**
* IMAGEGEN_PROMPT: pick the sentence the user actually typed.
*
* The transcript DSH hands us is not just that sentence: it carries the
* developer prompt, a runtime snapshot, the skill catalog, the MCP listing and
* memory pages, each as its own `user` message. Taking the last user message
* therefore picked up a `<system-reminder>` block, and Doubao drew that text
* into the picture — the reported "turn 1 step 1 / tup / tun" artefacts.
*
* A picture description is short and plain, so a message qualifies only when it
* is bounded in length and carries no known marker or XML-ish wrapper.
*/
const FRAMEWORK_MARKERS = [
	"Current runtime context",
	"Current working directory:",
	"Time sampled while preparing",
	"Elapsed since the preceding",
	"Available skills:",
	"[Plugin context from",
	"[the previous turn was interrupted",
	"<system-reminder>",
	"<available_skills>",
	"<mcp_catalog>",
	"<hindsight_pages>",
	"<hindsight_page_refresh>",
	"<hindsight_knowledge",
	"A skill is a reusable set of task-specific instructions",
	"The following MCP servers are available",
	"You are an AI agent powered by"
];
/** Anything longer than this is machine context, not a picture request. */
const MAX_IMAGE_PROMPT_CHARS = 2e3;
function stripInjectedBlocks(text) {
	return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<hindsight_page_refresh>[\s\S]*?<\/hindsight_page_refresh>/g, "").trim();
}
function looksLikeFramework(text) {
	const head = text.slice(0, 400);
	if (head.startsWith("<")) return true;
	if (/^[<\[]/.test(head) && head.includes(">")) return true;
	return FRAMEWORK_MARKERS.some((marker) => head.includes(marker));
}
function buildImagePrompt(all, outgoing) {
	const source = all.length > 0 ? all : outgoing;
	let fallback = "";
	for (let i = source.length - 1; i >= 0; i -= 1) {
		const message = source[i];
		if (message === null || typeof message !== "object") continue;
		if ((message.role ?? "user") !== "user") continue;
		const parts = message.content;
		if (Array.isArray(parts) && parts.some((part) => part?.type === "image_url")) return stripInjectedBlocks(flattenContent(parts.filter((part, index) => !(parts[index + 1]?.type === "image_url" && part?.type === "text" && /^Image .+; request preview \d+x\d+px\./.test(part.text))))) || "参考所附图片生成图片";
		const text = stripInjectedBlocks(flattenContent(message.content));
		if (text === "" || looksLikeFramework(text)) continue;
		if (text.length <= MAX_IMAGE_PROMPT_CHARS) return text;
		if (fallback === "") fallback = text.slice(0, MAX_IMAGE_PROMPT_CHARS);
	}
	return fallback;
}
/** Render the same turn for fitting and for full transcript assembly. */
function renderTurn(message) {
	const text = flattenContent(message.content);
	const role = message.role ?? "user";
	if (role === "tool") return text ? toolResultAsText(message.name, text) : void 0;
	if (role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
		const fencedCalls = message.tool_calls.map((tc) => {
			const fnName = tc.function?.name ?? "";
			const rawArgs = tc.function?.arguments;
			let parsedArgs = rawArgs ?? {};
			if (typeof rawArgs === "string") try {
				parsedArgs = JSON.parse(rawArgs);
			} catch {}
			return `\`\`\`doubao-tool\n${JSON.stringify({
				name: fnName,
				arguments: parsedArgs
			})}\n\`\`\``;
		}).join("\n\n");
		const trimmed = text.trim();
		return `[assistant] ${trimmed ? `${trimmed}\n\n${fencedCalls}` : fencedCalls}`;
	}
	if (!text) return void 0;
	return role === "user" ? text : `[${role}] ${text}`;
}
/** Flatten a transcript into one upstream message, keeping roles and tool results. */
function buildPrompt(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return "";
	const turns = [];
	for (const message of messages) {
		const turn = renderTurn(message);
		if (turn !== void 0) turns.push(turn);
	}
	return turns.join(TURN_SEPARATOR);
}
/** Return the longest suffix that fits without splitting a surrogate pair. */
function utf8Tail(text, byteLimit) {
	let start = text.length;
	let remaining = byteLimit;
	while (start > 0 && remaining > 0) {
		const last = text.charCodeAt(start - 1);
		const previous = text.charCodeAt(start - 2);
		const pair = last >= 56320 && last <= 57343 && previous >= 55296 && previous <= 56319;
		const bytes = pair ? 4 : last < 128 ? 1 : last < 2048 ? 2 : 3;
		if (bytes > remaining) break;
		remaining -= bytes;
		start -= pair ? 2 : 1;
	}
	return text.slice(start);
}
function clipTurn(message, budget) {
	const overhead = Buffer.byteLength(renderTurn({
		...message,
		content: "x"
	}) ?? "x") - 1;
	const content = utf8Tail(flattenContent(message.content), budget - overhead);
	const clipped = {
		...message,
		content
	};
	const prompt = renderTurn(clipped) ?? "";
	if (prompt === "" || Buffer.byteLength(prompt) > budget) return void 0;
	return {
		message: clipped,
		prompt
	};
}
/** Keep the longest suffix under the prompt budget, including the tool contract. */
function fitPromptToByteBudget(messages, contractText) {
	const budget = 211808 - Buffer.byteLength(contractText);
	const turns = [];
	let used = 0;
	let keepFrom = 0;
	let dropped = 0;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		const turn = renderTurn(message);
		if (turn === void 0) continue;
		const bytes = Buffer.byteLength(turn) + (turns.length === 0 ? 0 : 2);
		if (used + bytes > budget) {
			if (turns.length === 0) {
				const clipped = clipTurn(message, budget);
				return clipped === void 0 ? {
					messages: [],
					dropped: messages.length,
					truncated: true,
					prompt: ""
				} : {
					messages: [clipped.message, ...messages.slice(index + 1)],
					dropped: index,
					truncated: true,
					prompt: clipped.prompt
				};
			}
			dropped = keepFrom;
			break;
		}
		keepFrom = index;
		used += bytes;
		turns.push(turn);
	}
	return {
		messages: messages.slice(dropped),
		dropped,
		truncated: false,
		prompt: turns.reverse().join(TURN_SEPARATOR)
	};
}
/** 围栏开头：```doubao-tool（契约要求的工具围栏）或 ```json（兼容回退解析）。 */
const FENCE_OPEN_RE = /```[ \t]{0,8}(?:doubao-tool|[jJ][sS][oO][nN])/;
/**
* 从缓冲区头部取出可以安全下发的文本。
*
* 命中围栏（或 json 围栏）就只发它之前的部分，其余全部扣住；没命中则保留
* {@link FENCE_HOLD_CHARS} 个字符的尾部——它可能是某个开头的残缺前缀。
*/
function releaseText(buffer) {
	const open = buffer.search(FENCE_OPEN_RE);
	if (open >= 0) return {
		emit: buffer.slice(0, open),
		rest: buffer.slice(open),
		fenced: true
	};
	const keep = Math.min(buffer.length, 24);
	return {
		emit: buffer.slice(0, buffer.length - keep),
		rest: buffer.slice(buffer.length - keep),
		fenced: false
	};
}
/**
* 收尾对账：最终可见文本里尚未下发的差额。
*
* `finalText` 是解析掉围栏之后、trim 过的可见正文，`streamed` 是已经发给客户端的
* 文本。正常情况下前者是后者的超集，差额就是被扣住的尾部和围栏之后的正文。
* 若首尾 trim 让前缀对不齐，就退一步比较去掉前导空白的版本；仍对不齐则不再补发
* （已经发出去的内容无法撤回，宁可少发也不重复）。
*/
function unsentRemainder(finalText, streamed) {
	if (finalText === "") return "";
	if (streamed === "") return finalText;
	if (finalText.startsWith(streamed)) return finalText.slice(streamed.length);
	const trimmedStream = streamed.replace(/^\s+/, "");
	const trimmedFinal = finalText.replace(/^\s+/, "");
	if (trimmedFinal !== "" && trimmedFinal.startsWith(trimmedStream)) return trimmedFinal.slice(trimmedStream.length);
	return "";
}
/**
* 补发时是否需要先断开一行。
*
* 只有围栏真的被解析掉时才需要：围栏两侧的换行会随围栏一起消失，直接拼会把
* 「前言」和「后记」粘成一句。没有围栏时差额只是被扣住的尾巴，是同一句话的
* 续写，插入空行反而把正文拆成两段。
*/
function remainderSeparator(remainder, streamed, fenced) {
	if (!fenced) return "";
	if (remainder === "" || streamed === "") return "";
	if (/^\s/.test(remainder) || /\n$/.test(streamed)) return "";
	return "\n\n";
}
//#endregion
//#region src/doubao-stats.ts
const DOUBAO_STATS_MAX_SESSIONS = 64;
function computeTps(tokens, decodeMs) {
	if (tokens <= 0 || decodeMs <= 0) return null;
	return Number((tokens / (decodeMs / 1e3)).toFixed(1));
}
function sanitizeDuration(ms) {
	return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}
/** Tracks runtime token usage and session statistics across Doubao turns. */
var DoubaoStatsTracker = class {
	maxSessions;
	startedAt;
	updatedAt;
	requests = 0;
	succeeded = 0;
	failed = 0;
	continuations = 0;
	promptTokens = 0;
	uncachedInputTokens = 0;
	cachedInputTokens = 0;
	completionTokens = 0;
	reasoningTokens = 0;
	totalTokens = 0;
	ttftSumMs = 0;
	ttftSamples = 0;
	decodeMs = 0;
	decodeTokens = 0;
	totalDurationMs = 0;
	lastTurn = null;
	byModel = /* @__PURE__ */ new Map();
	sessions = /* @__PURE__ */ new Map();
	constructor(maxSessions = 64, now = Date.now()) {
		this.maxSessions = maxSessions;
		this.startedAt = now;
		this.updatedAt = now;
	}
	getOrInitModel(model) {
		let entry = this.byModel.get(model);
		if (entry === void 0) {
			entry = {
				model,
				requests: 0,
				succeeded: 0,
				failed: 0,
				promptTokens: 0,
				cachedInputTokens: 0,
				completionTokens: 0,
				reasoningTokens: 0,
				totalTokens: 0
			};
			this.byModel.set(model, entry);
		}
		return entry;
	}
	recordSuccess(input) {
		const now = input.now ?? Date.now();
		const durationMs = sanitizeDuration(input.durationMs);
		const decodeMs = sanitizeDuration(input.decodeMs);
		const ttftMs = input.ttftMs !== null && Number.isFinite(input.ttftMs) && input.ttftMs >= 0 ? Math.round(input.ttftMs) : null;
		this.updatedAt = now;
		this.requests += 1;
		this.succeeded += 1;
		if (input.continuation) this.continuations += 1;
		this.promptTokens += input.usage.promptTokens;
		this.uncachedInputTokens += input.usage.uncachedInputTokens;
		this.cachedInputTokens += input.usage.cachedInputTokens;
		this.completionTokens += input.usage.completionTokens;
		this.reasoningTokens += input.usage.reasoningTokens;
		this.totalTokens += input.usage.totalTokens;
		this.totalDurationMs += durationMs;
		if (ttftMs !== null) {
			this.ttftSumMs += ttftMs;
			this.ttftSamples += 1;
		}
		if (decodeMs > 0 && input.usage.completionTokens > 0) {
			this.decodeMs += decodeMs;
			this.decodeTokens += input.usage.completionTokens;
		}
		const modelEntry = this.getOrInitModel(input.model);
		modelEntry.requests += 1;
		modelEntry.succeeded += 1;
		modelEntry.promptTokens += input.usage.promptTokens;
		modelEntry.cachedInputTokens += input.usage.cachedInputTokens;
		modelEntry.completionTokens += input.usage.completionTokens;
		modelEntry.reasoningTokens += input.usage.reasoningTokens;
		modelEntry.totalTokens += input.usage.totalTokens;
		const tps = computeTps(input.usage.completionTokens, decodeMs);
		if (input.sessionKey !== void 0 && input.sessionKey !== "") {
			const existing = this.sessions.get(input.sessionKey);
			if (existing !== void 0) this.sessions.delete(input.sessionKey);
			const next = existing === void 0 ? {
				sessionKey: input.sessionKey,
				lastModel: input.model,
				turns: 1,
				continuations: input.continuation ? 1 : 0,
				promptTokens: input.usage.promptTokens,
				uncachedInputTokens: input.usage.uncachedInputTokens,
				cachedInputTokens: input.usage.cachedInputTokens,
				completionTokens: input.usage.completionTokens,
				reasoningTokens: input.usage.reasoningTokens,
				totalTokens: input.usage.totalTokens,
				lastTtftMs: ttftMs,
				lastTps: tps,
				lastActiveAt: now
			} : {
				...existing,
				lastModel: input.model,
				turns: existing.turns + 1,
				continuations: existing.continuations + (input.continuation ? 1 : 0),
				promptTokens: existing.promptTokens + input.usage.promptTokens,
				uncachedInputTokens: existing.uncachedInputTokens + input.usage.uncachedInputTokens,
				cachedInputTokens: existing.cachedInputTokens + input.usage.cachedInputTokens,
				completionTokens: existing.completionTokens + input.usage.completionTokens,
				reasoningTokens: existing.reasoningTokens + input.usage.reasoningTokens,
				totalTokens: existing.totalTokens + input.usage.totalTokens,
				lastTtftMs: ttftMs,
				lastTps: tps,
				lastActiveAt: now
			};
			this.sessions.set(input.sessionKey, next);
			while (this.sessions.size > this.maxSessions) {
				const oldest = this.sessions.keys().next().value;
				if (oldest === void 0) break;
				this.sessions.delete(oldest);
			}
		}
		this.lastTurn = {
			at: now,
			model: input.model,
			stream: input.stream,
			continuation: input.continuation,
			promptTokens: input.usage.promptTokens,
			uncachedInputTokens: input.usage.uncachedInputTokens,
			cachedInputTokens: input.usage.cachedInputTokens,
			completionTokens: input.usage.completionTokens,
			reasoningTokens: input.usage.reasoningTokens,
			totalTokens: input.usage.totalTokens,
			ttftMs,
			durationMs,
			decodeMs,
			tps,
			upstreamContextWindow: input.upstreamContextWindow ?? null,
			upstreamFirstPacketMs: input.upstreamFirstPacketMs ?? null,
			upstreamAckMs: input.upstreamAckMs ?? null
		};
	}
	recordFailure(input) {
		const now = input.now ?? Date.now();
		const durationMs = sanitizeDuration(input.durationMs);
		this.updatedAt = now;
		this.requests += 1;
		this.failed += 1;
		this.totalDurationMs += durationMs;
		const modelEntry = this.getOrInitModel(input.model);
		modelEntry.requests += 1;
		modelEntry.failed += 1;
	}
	reset(now = Date.now()) {
		this.startedAt = now;
		this.updatedAt = now;
		this.requests = 0;
		this.succeeded = 0;
		this.failed = 0;
		this.continuations = 0;
		this.promptTokens = 0;
		this.uncachedInputTokens = 0;
		this.cachedInputTokens = 0;
		this.completionTokens = 0;
		this.reasoningTokens = 0;
		this.totalTokens = 0;
		this.ttftSumMs = 0;
		this.ttftSamples = 0;
		this.decodeMs = 0;
		this.decodeTokens = 0;
		this.totalDurationMs = 0;
		this.lastTurn = null;
		this.byModel.clear();
		this.sessions.clear();
	}
	snapshot(activeConversations = 0) {
		const cacheHitRate = this.promptTokens > 0 ? Number(Math.min(1, this.cachedInputTokens / this.promptTokens).toFixed(4)) : null;
		return {
			ok: true,
			startedAt: this.startedAt,
			updatedAt: this.updatedAt,
			activeConversations,
			totals: {
				requests: this.requests,
				succeeded: this.succeeded,
				failed: this.failed,
				continuations: this.continuations,
				promptTokens: this.promptTokens,
				uncachedInputTokens: this.uncachedInputTokens,
				cachedInputTokens: this.cachedInputTokens,
				completionTokens: this.completionTokens,
				reasoningTokens: this.reasoningTokens,
				totalTokens: this.totalTokens,
				cacheHitRate,
				avgTtftMs: this.ttftSamples > 0 ? Math.round(this.ttftSumMs / this.ttftSamples) : null,
				avgTps: computeTps(this.decodeTokens, this.decodeMs),
				totalDurationMs: this.totalDurationMs,
				decodeMs: this.decodeMs,
				decodeTokens: this.decodeTokens
			},
			byModel: [...this.byModel.values()],
			sessions: [...this.sessions.values()].reverse(),
			lastTurn: this.lastTurn
		};
	}
};
//#endregion
//#region src/doubao-imagegen.ts
/**
* OpenAI-shaped image generation for the Doubao plugin.
*
* WHAT THIS ADDS. The plugin already generates pictures: the catalog carries an
* `image-gen` entry and the chat route runs that turn under Doubao's `imageGen`
* skill (`input_skill: {skill_id:"3", skill_type:3}`), which answers with a real
* creation block (`rc_gen_image/*.jpeg` from Seedream). What it could NOT do is
* serve a client that speaks OpenAI's IMAGE endpoint instead of its CHAT
* endpoint: `dsh-image-gen` and every other `/v1/images/generations` consumer
* posts a `{prompt, n, size}` body and reads `data[].b64_json`, and the shim
* answered that with `404 unsupported route`. Those consumers therefore had to
* bolt on a separate bridge plugin with its own loopback server, its own login
* reading and its own quota accounting.
*
* This module closes that gap inside the plugin: the same Doubao session, the
* same account pool, the same quota gate and the same statistics now answer the
* images endpoint too.
*
* WHAT IS DELIBERATELY NOT CLAIMED. Doubao's `imageGen` skill takes no size or
* aspect-ratio parameter — the server decides the picture's dimensions, and the
* creation block reports them back. So a caller asking for `1024x1024` gets what
* Doubao drew, with the real `width` / `height` reported and `size_applied:
* false` next to the echoed request. Inventing a client-side resize to make the
* answer LOOK honoured would hide the truth behind a resample.
*
* SECURITY. This module is transport-free: it validates a body, sniffs bytes and
* compares a bearer. The HTTP half lives in ./doubao-shim.ts, where the inbound
* hardening (loopback bind, Host/Origin checks) already applies to every route.
*
* @module dsh-connect-doubao-diy/imagegen
*/
/** The OpenAI image-generation route the shim answers. */
const IMAGEGEN_PATH = "/v1/images/generations";
/** Chat-completion-shaped alias: some image clients post here with a bare prompt. */
const IMAGEGEN_ALT_PATH = "/v1/images";
/**
* Picture count one request may ask for.
*
* Doubao draws at most four creations in one turn (measured on the app's own
* 「生图」 flow), so this is the upstream ceiling, not an invented budget.
*/
const IMAGEGEN_MAX_IMAGES = 4;
/** Longest prompt worth sending; Doubao's own byte ceiling is far above this. */
const IMAGEGEN_MAX_PROMPT_CHARS = 8e3;
/**
* Validate an `/v1/images/generations` body.
*
* Deliberately permissive about WHICH field carries the prompt (`prompt`, or a
* `messages` transcript) and strict about everything that reaches upstream:
* a non-string prompt, a count of zero, and an over-long prompt all fail here
* rather than becoming a confusing upstream rejection after quota was spent.
*/
function parseImagesBody(raw, maxImages = 4) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {
		status: 400,
		code: "invalid_request",
		message: "request body must be a JSON object"
	};
	const body = raw;
	const rawPrompt = body.prompt;
	let prompt;
	if (rawPrompt !== void 0) {
		if (typeof rawPrompt !== "string") return {
			status: 400,
			code: "invalid_request",
			message: "prompt must be a string"
		};
		prompt = rawPrompt.trim();
	} else if (!Array.isArray(body.messages)) return {
		status: 400,
		code: "invalid_request",
		message: "prompt is required"
	};
	const rawCount = body.n;
	let n = 1;
	if (rawCount !== void 0) {
		if (typeof rawCount !== "number" || !Number.isInteger(rawCount) || rawCount < 1) return {
			status: 400,
			code: "invalid_request",
			message: "n must be a positive integer"
		};
		n = Math.min(rawCount, maxImages);
	}
	const rawSize = body.size;
	if (rawSize !== void 0 && typeof rawSize !== "string") return {
		status: 400,
		code: "invalid_request",
		message: "size must be a string"
	};
	const rawModel = body.model;
	if (rawModel !== void 0 && typeof rawModel !== "string") return {
		status: 400,
		code: "invalid_request",
		message: "model must be a string"
	};
	return {
		prompt,
		...Array.isArray(body.messages) ? { messages: body.messages } : { messages: void 0 },
		n,
		...typeof rawSize === "string" ? { size: rawSize.trim() || void 0 } : { size: void 0 },
		...typeof rawModel === "string" ? { model: rawModel.trim() || void 0 } : { model: void 0 }
	};
}
/** A prompt that survived validation and is fit to send upstream. */
function validPrompt(prompt) {
	if (prompt === void 0 || prompt === "") return {
		status: 400,
		code: "invalid_request",
		message: "no usable prompt content"
	};
	if (prompt.length > 8e3) return {
		status: 400,
		code: "invalid_request",
		message: `prompt is longer than ${IMAGEGEN_MAX_PROMPT_CHARS} characters`
	};
}
/**
* Whether an `Authorization` header presents the configured image token.
*
* Constant time, like the chat route's shared secret: the comparison's cost must
* not leak how much of the guess was right. A configured-but-empty token is
* handled BEFORE this call (the route is disabled), so an empty bearer can never
* match here.
*/
function imagegenTokenOk(header, token) {
	if (typeof header !== "string") return false;
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	if (match === null) return false;
	const presented = Buffer.from(match[1]);
	const expected = Buffer.from(token);
	if (presented.length !== expected.length) return false;
	return timingSafeEqual(presented, expected);
}
/** A download that produced no usable picture. */
var ImagegenDownloadError = class extends Error {
	kindHint;
	constructor(message, kindHint) {
		super(message);
		this.name = "ImagegenDownloadError";
		this.kindHint = kindHint;
	}
};
/**
* Sniff a picture's media type from its magic bytes.
*
* The signed Doubao URLs carry no usable `Content-Type` for every asset, and a
* base64 payload is only useful to the caller if the type next to it is the one
* the bytes really are.
*/
function sniffImageType(bytes) {
	if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
	if (bytes.length >= 6 && bytes[0] === 82 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 70 && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80) return "image/webp";
	if (bytes.length >= 6 && bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 56) return "image/gif";
	return "application/octet-stream";
}
/**
* Fetch one generated picture into memory, capped and deadline-bound.
*
* Size is measured on the way in, not from `Content-Length`, because an upstream
* that lies about the header must not be able to allocate first and refuse
* later. Over the cap the download is aborted rather than truncated: a half a
* picture is not a picture.
*/
async function downloadImageBytes(url, options = {}) {
	const maxBytes = options.maxBytes ?? 25165824;
	const timeoutMs = options.timeoutMs ?? 3e4;
	const fetchImpl = options.fetchImpl ?? ((target, init) => fetch(target, init));
	const timeout = AbortSignal.timeout(timeoutMs);
	const signal = options.signal === void 0 ? timeout : AbortSignal.any([timeout, options.signal]);
	let response;
	try {
		response = await fetchImpl(url, { signal });
	} catch (error) {
		if (signal.aborted) throw new ImagegenDownloadError(`下载生成图超时（${Math.round(timeoutMs / 1e3)} 秒内没有完成）`, "timeout");
		throw new ImagegenDownloadError(`下载生成图失败：${error instanceof Error ? error.message : String(error)}`, "unreachable");
	}
	if (!response.ok) throw new ImagegenDownloadError(`下载生成图失败：HTTP ${response.status}`, "unreachable");
	const chunks = [];
	let received = 0;
	try {
		if (response.body === null) throw new ImagegenDownloadError("下载生成图失败：响应没有内容", "unreachable");
		for await (const chunk of response.body) {
			received += chunk.length;
			if (received > maxBytes) throw new ImagegenDownloadError(`生成图超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限，已中止`, "too_large");
			chunks.push(Buffer.from(chunk));
		}
	} catch (error) {
		if (error instanceof ImagegenDownloadError) throw error;
		if (signal.aborted) throw new ImagegenDownloadError(`下载生成图超时（${Math.round(timeoutMs / 1e3)} 秒内没有完成）`, "timeout");
		throw new ImagegenDownloadError(`下载生成图失败：${error instanceof Error ? error.message : String(error)}`, "unreachable");
	}
	const bytes = Buffer.concat(chunks);
	if (bytes.length === 0) throw new ImagegenDownloadError("下载生成图失败：响应为空", "unreachable");
	return {
		bytes,
		mimeType: sniffImageType(bytes)
	};
}
/**
* Turn one downloaded picture into an OpenAI `data[]` entry.
*
* `url` is included alongside `b64_json` on purpose: the signed Doubao URLs are
* long-lived (`x-expires` in 2037 on the captured ones), so a consumer that only
* wanted a link never has to pay for a second generation.
*/
function imageToDataItem(image, bytes, mimeType) {
	return {
		b64_json: bytes.toString("base64"),
		mime_type: mimeType,
		url: image.url,
		...image.width !== void 0 ? { width: image.width } : {},
		...image.height !== void 0 ? { height: image.height } : {},
		...image.taskId !== void 0 ? { task_id: image.taskId } : {}
	};
}
//#endregion
//#region src/doubao-image-cache.ts
/**
* Render generated images as Markdown so they survive a text-only transport.
*
* The OpenAI surface pi-ai speaks has no image part on the assistant side, so
* the URL in text is what reaches the user — and it is also what makes the
* Harness able to download the file afterwards.
*/
function imageMarkdown(images) {
	if (images.length === 0) return "";
	return images.map((image, i) => `![豆包生图 ${i + 1}](${markdownSafeUrl(image.url)})`).join("\n\n");
}
/**
* Where generated pictures are kept.
*
* `DSH_DOUBAO_IMAGES_DIR` overrides it — for a small system drive, a roaming
* profile, or a test fixture. The default sits next to the credential cache so
* the whole plugin owns one directory under `~/.dsh`.
*/
function imageCacheDir() {
	const override = process.env.DSH_DOUBAO_IMAGES_DIR?.trim();
	return override !== void 0 && override !== "" ? override : join(homeDir(), ".dsh", "doubao-images");
}
/** Per-download deadline. A CDN that goes quiet used to hang the turn forever. */
const IMAGE_DOWNLOAD_TIMEOUT_MS = 2e4;
/**
* Largest single picture worth keeping.
*
* A 2048×2048 JPEG is well under 8 MB; 24 MB is enough head-room for a
* lossless take while still bounding what one upstream response can pin on
* disk. Past the cap the picture is dropped and the URL stays in its place.
*/
const IMAGE_MAX_BYTES = 25165824;
/**
* How many pictures one turn will save locally.
*
* The rest keep their (already Markdown-safe) URLs: a runaway creation block
* with fifty images is a bug upstream, not a reason to start fifty downloads.
*/
const IMAGE_MAX_EMBEDDED = 8;
/** Pictures older than this are pruned at startup. */
const IMAGE_CACHE_TTL_MS = 2592e6;
/**
* And an abandoned download is given up on much sooner.
*
* A `.part` file means the process died (or the socket did) between `create`
* and `rename`; nobody will ever reference it, so keeping it for the full
* picture lifetime only wastes the disk it occupies.
*/
const IMAGE_PART_TTL_MS = 864e5;
/** And the directory as a whole is kept under this. */
const IMAGE_CACHE_MAX_BYTES = 536870912;
/** Stream pictures to disk and keep their links on download or storage errors. */
async function imageMarkdownLocal(images, options = {}) {
	if (images.length === 0 || options.signal?.aborted) return "";
	const maxBytes = options.maxBytes ?? IMAGE_MAX_BYTES;
	const dir = imageCacheDir();
	const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-").slice(0, 19);
	try {
		await mkdir(dir, { recursive: true });
	} catch {
		return imageMarkdown(images);
	}
	return (await Promise.all(images.map(async (image, i) => {
		const label = `豆包生图 ${i + 1}`;
		const fallback = `![${label}](${markdownSafeUrl(image.url)})`;
		if (i >= IMAGE_MAX_EMBEDDED) return fallback;
		const file = join(dir, `doubao-${stamp}-${randomBytes(3).toString("hex")}-${i + 1}.png`);
		const temp = `${file}.part`;
		try {
			const timeout = AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS);
			const signal = options.signal === void 0 ? timeout : AbortSignal.any([options.signal, timeout]);
			signal.throwIfAborted();
			const res = await fetch(image.url, { signal });
			if (res.body === null) return fallback;
			if (!res.ok) {
				await res.body.cancel().catch(() => {});
				return fallback;
			}
			let received = 0;
			const meter = new Transform({ transform(chunk, _encoding, callback) {
				received += chunk.length;
				if (received > maxBytes) {
					callback(/* @__PURE__ */ new Error("image exceeds the local cache size cap"));
					return;
				}
				callback(null, chunk);
			} });
			const source = Readable.fromWeb(res.body);
			await pipeline(source, meter, createWriteStream(temp), { signal });
			signal.throwIfAborted();
			if (received === 0) {
				await rm(temp, { force: true }).catch(() => {});
				return fallback;
			}
			await rename(temp, file);
			return `![${label}](${file.replace(/\\/g, "/")})`;
		} catch {
			await rm(temp, { force: true }).catch(() => {});
			return fallback;
		}
	}))).join("\n\n");
}
/**
* Trim the picture cache: age first, then total size.
*
* Both bounds exist because the directory is otherwise unbounded — a heavy
* image user accumulates hundreds of megabytes that nothing ever revisits,
* and it lives in the user's home directory rather than under any store
* with an eviction policy. Pruning runs at plugin startup (never on the
* request path) and only touches files this plugin writes, including
* abandoned `.part` leftovers.
*
* Returns `{ removed, keptBytes }` for the diagnostics line; failures are
* swallowed because a cache that cannot be cleaned must not stop the plugin.
*/
async function pruneImageCache(options = {}) {
	const dir = options.dir ?? imageCacheDir();
	const now = options.now ?? Date.now();
	const ttlMs = options.ttlMs ?? IMAGE_CACHE_TTL_MS;
	const maxBytes = options.maxBytes ?? IMAGE_CACHE_MAX_BYTES;
	let removed = 0;
	try {
		const entries = await readdir(dir, { withFileTypes: true });
		const kept = [];
		for (const entry of entries) {
			if (!entry.isFile() || !/^doubao-.*\.(png|part)$/.test(entry.name)) continue;
			const path = join(dir, entry.name);
			try {
				const info = await stat(path);
				const ageLimit = entry.name.endsWith(".part") ? Math.min(ttlMs, IMAGE_PART_TTL_MS) : ttlMs;
				if (now - info.mtimeMs > ageLimit) {
					await rm(path, { force: true });
					removed += 1;
					continue;
				}
				kept.push({
					path,
					size: info.size,
					mtimeMs: info.mtimeMs
				});
			} catch {}
		}
		let keptBytes = kept.reduce((total, file) => total + file.size, 0);
		if (keptBytes > maxBytes) {
			kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
			for (const file of kept) {
				if (keptBytes <= maxBytes) break;
				try {
					await rm(file.path, { force: true });
					keptBytes -= file.size;
					removed += 1;
				} catch {}
			}
		}
		return {
			removed,
			keptBytes
		};
	} catch {
		return {
			removed,
			keptBytes: 0
		};
	}
}
/**
* IMAGEGEN_URL_SAFE: make a CDN URL survive Markdown link parsing.
*
* Doubao's signed URLs carry `~tplv-…` and `x-signature=…%3D`. A bare `~` is the
* strikethrough marker, so the link breaks and the Harness renders
* 「图片无法预览：*」 instead of the picture. Percent-encoding the path segment
* keeps the bytes identical while removing the ambiguous characters.
*/
function markdownSafeUrl(raw) {
	if (typeof raw !== "string" || raw === "") return "";
	const q = raw.indexOf("?");
	const path = q === -1 ? raw : raw.slice(0, q);
	const query = q === -1 ? "" : raw.slice(q);
	return path.replace(/~/g, "%7E").replace(/\(/g, "%28").replace(/\)/g, "%29") + query.replace(/\(/g, "%28").replace(/\)/g, "%29");
}
//#endregion
//#region src/doubao-shim.ts
/**
* Loopback shim for the Doubao route.
*
* pi-ai's OpenAI-completions API object wants an OpenAI-shaped HTTP endpoint.
* Doubao speaks a private three-line streaming dialect at a different origin,
* with credentials resolved out of a Chromium profile rather than a bearer
* token. This shim is the boundary: it terminates an OpenAI-shaped request on
* an ephemeral 127.0.0.1 port and speaks Doubao upstream.
*
* SECURITY. Everything in the inbound half is upstream-independent hardening
* and is kept deliberately identical to `dsh-connect-workbuddy`'s shim:
*
*   * binds 127.0.0.1 only, on an ephemeral port;
*   * Host header must name loopback (drops DNS-rebinding pages);
*   * a browser-sent Origin must be loopback;
*   * a per-process shared secret, compared in constant time, which pi-ai
*     sends as `Authorization: Bearer`. The secret NEVER leaves this process
*     and is never forwarded upstream — Doubao authenticates on the cookie
*     jar, which the shim resolves per request;
*   * chat POSTs must be `application/json`;
*   * request bodies are size-capped.
*
* Nothing that leaves this process carries the shared secret except the
* loopback hop, and nothing that arrives is trusted without passing all of the
* above.
*
* 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）；
*   入站加固层的做法（loopback 绑定、Host/Origin 校验、常量时间 bearer 比对、
*   JSON content-type 强制、body 上限）由该项目确立，本文件原样复用其安全策略。
*
* @module dsh-connect-doubao-diy/shim
*/
/** Hostnames the inbound half will accept. */
const LOOPBACK_HOSTS$1 = /* @__PURE__ */ new Set([
	"127.0.0.1",
	"localhost",
	"[::1]"
]);
/**
* Cap on an inbound chat body. The multimodal budget is derived from the image
* decoder's own 10 MiB × 6 contract (base64 included), not an unrelated 4 MiB
* ceiling that rejected ordinary phone photos before they could be decoded.
*/
const MAX_BODY_BYTES = MAX_INBOUND_BODY_BYTES;
/** Strip a port and IPv6 brackets from a Host/Origin hostname. */
function hostnameOfHost(host) {
	let hostname = host.trim();
	if (hostname.startsWith("[")) {
		const end = hostname.indexOf("]");
		return end === -1 ? hostname : hostname.slice(0, end + 1);
	}
	const colon = hostname.lastIndexOf(":");
	if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon);
	return hostname;
}
/**
* The Host header must name loopback. A DNS-rebinding page re-resolves an
* attacker domain to 127.0.0.1 but still sends its own domain in Host, so this
* drops those before any routing happens.
*/
function hostIsLoopback(host) {
	if (host === void 0 || host.trim() === "") return false;
	return LOOPBACK_HOSTS$1.has(hostnameOfHost(host));
}
/**
* A browser-sent Origin must be loopback. Non-browser clients send no Origin
* at all and pass.
*/
function originIsLoopback(origin) {
	if (origin === void 0 || origin.trim() === "") return true;
	try {
		const { hostname } = new URL(origin);
		return LOOPBACK_HOSTS$1.has(hostname) || hostname === "::1";
	} catch {
		return false;
	}
}
/** Chat-completion POSTs must carry a JSON body type (simple-request CSRF drops here). */
function isJsonContentType(req) {
	const type = req.headers["content-type"];
	return typeof type === "string" && type.trim().toLowerCase().startsWith("application/json");
}
/** HTTP status each Doubao failure class surfaces as. */
const KIND_STATUS = {
	context_overflow: 400,
	rate_limited: 429,
	quota_exhausted: 429,
	session_dead: 401,
	network: 502,
	upstream: 502,
	task_runtime_unavailable: 409,
	content_blocked: 400,
	project_rejected: 400
};
function writeJson(res, status, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body)
	});
	res.end(body);
}
/** OpenAI-shaped error envelope, which is what pi-ai parses. */
function writeOpenAIError(res, status, code, message) {
	writeJson(res, status, { error: {
		message,
		type: code,
		code
	} });
}
function isJsonObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isInboundChatRequest(body) {
	if (!isJsonObject(body)) return false;
	const { model, messages, tools } = body;
	if (model !== void 0 && typeof model !== "string") return false;
	if (tools !== void 0 && (!Array.isArray(tools) || !tools.every(isJsonObject))) return false;
	return messages === void 0 || Array.isArray(messages) && messages.every((message) => isJsonObject(message) && (message.tool_calls == null || Array.isArray(message.tool_calls) && message.tool_calls.every(isJsonObject)));
}
/**
* Translate the adapter's thinking-level spelling into a Doubao level id.
*
* The adapter already speaks catalog ids, and those are the same five the client
* menu offers (低 / 中 / 高 / 极高 / 最高), so this is mostly a passthrough — but
* pi-ai's own spellings can still arrive from a hand-written request, and those
* collapse onto the nearest Doubao rung: `minimal` means 低, `medium` means 中.
* An unrecognised or absent value leaves the default in place.
*/
function toDoubaoLevel(spelling) {
	switch (spelling) {
		case "minimal":
		case "low": return "low";
		case "medium": return "mid";
		case "high": return "high";
		case "xhigh": return "xhigh";
		case "max": return "max";
		default: return;
	}
}
/**
* The catalog as this process last resolved it — WITHOUT a refresh.
*
* `liveModels()` is correct for the picker and the settings card, because those
* can afford a re-read. It is wrong HERE: this runs per request, and when the
* 10-minute memo lapses the re-read does synchronous disk work (a JSON.parse of
* the client's Preferences plus a full read of every LevelDB segment) on the
* request path, blocking the event loop for every stream the host is serving.
*
* A stale snapshot is harmless for what this file asks: whether a model id is
* filed under 「工作任务」 and whether this release has a display name for it.
* Both change only when Doubao ships a model, and the next discovery refresh —
* which the picker, the card and the periodic refresh all trigger on their own
* threads of control — picks that up.
*/
function catalogSnapshot() {
	return peekModels() ?? DOUBAO_MODELS;
}
/**
* Name the model a request ASKED for, in words a user can read.
*
* Doubao's `model_item_key` values are opaque (`0`, `3`, `5`, `seed-lite-7b`),
* so the wire key means nothing outside the client. Returning the name — and
* naming the field `requested_model` rather than `model` — keeps the statement
* inside what we actually know: this is what we sent, not what served the
* reply. An id the catalog does not know is echoed verbatim with `unknown`, so
* a typo cannot be mistaken for a valid model.
*/
function describeRequestedModel(key) {
	if (key === void 0) {
		const fallback = findDoubaoModel(void 0);
		return {
			name: fallback.name,
			item_key: fallback.id
		};
	}
	const discovered = catalogSnapshot().find((model) => model.id === key);
	if (discovered !== void 0) return {
		name: discovered.name,
		item_key: key
	};
	return DOUBAO_MODELS.some((model) => model.id === key) ? {
		name: findDoubaoModel(key).name,
		item_key: key
	} : {
		name: key,
		item_key: key,
		unknown: true
	};
}
/**
* Resolve the per-request upstream knobs from an inbound request.
*
* Without this the shim would silently discard the model the caller picked:
* the inbound `model` is a catalog id that IS Doubao's `model_item_key`, and
* `reasoning_effort` is the adapter's level spelling.
*/
function requestOptions(parsed) {
	const level = toDoubaoLevel(parsed.reasoning_effort);
	/**
	* The 深度思考 switch, ON by default.
	*
	* The level the picker sends only reaches the wire as `reasoning_effort`
	* (3/4/5), and the server ignores it for thinking unless this switch is also
	* open: measured 2026-11-07, the same model answered with `thinking: false`
	* while effort was already 5, because every turn went out as an ordinary one
	* with `need_deep_think: 0`. Without this the picker's 低/中/高 is a control
	* that changes nothing — which is exactly what it looked like.
	*
	* `DSH_DOUBAO_DEEP_THINK=0` turns it back off, for the one case worth
	* debugging that way: a thinking turn whose first token arrives much later.
	*
	* 「工作任务」 models are deliberately left UNSET rather than sent `true`:
	* their captured shape is `need_deep_think: 10001`, and `buildChatBody` only
	* emits it while `deepThink` is `undefined`. Passing a boolean here would
	* silently downgrade every task turn to the chat shape.
	*/
	if (isImageModel(parsed.model)) return {
		modelKey: "0",
		skill: "imageGen",
		deepThink: false
	};
	const discovered = catalogSnapshot().find((model) => model.id === parsed.model);
	const officialMode = menuMode(parsed.model);
	const taskModel = officialMode ?? (isTaskModel(parsed.model) || discovered?.taskMode === true || parsed.model !== void 0 && isDiscoveredTaskModel(parsed.model));
	return {
		...taskModel ? {} : { deepThink: parsed.reasoning_effort === "off" ? false : process.env.DSH_DOUBAO_DEEP_THINK !== "0" },
		...parsed.model === void 0 ? {} : { modelKey: parsed.model },
		...level === void 0 ? {} : { reasoningLevel: level },
		...taskModel ? { taskMode: true } : officialMode === false && isTaskModel(parsed.model) ? { taskMode: false } : {}
	};
}
/**
* The `error.type` / `error.code` string for one class of failure.
*
* pi-ai's retry policy reads these names, so they are a contract, not cosmetics:
* a non-retryable failure that says TIMEOUT invites a retry storm that cannot
* succeed.
*/
/**
* Doubao's request-body ceiling, in UTF-8 bytes of message text.
*
* Measured 2026-11-22 against the live endpoint: 262,144 ASCII characters are
* accepted and 262,145 are rejected with 710020202, so the bound is exactly
* 256 KiB on the encoded text. Tokens are NOT the unit here — the server
* answers "common invalid param" rather than a context-length error, which is
* why this used to surface as an unactionable parameter failure.
*/
const DOUBAO_MAX_BODY_BYTES = 262144;
/**
* Re-label an invalid-param rejection as a context overflow when the prompt is
* provably over the ceiling.
*
* The two causes share one server code, so the size is what tells them apart —
* and the size is something we can measure locally before spending a retry.
*/
function overflowIfOversized(error, prompt) {
	if (!isInvalidParamFailure(error)) return error;
	const bytes = Buffer.byteLength(prompt, "utf8");
	if (bytes <= DOUBAO_MAX_BODY_BYTES) return error;
	return new DoubaoUpstreamError(`context window exceeded: 豆包请求体 ${bytes} 字节，超过上限 ${DOUBAO_MAX_BODY_BYTES} 字节（256 KiB）。请压缩上下文或缩短单条消息后重试。`, void 0, false, { kind: "context_overflow" });
}
function errorCodeFor(kind, retryable) {
	if (kind === "context_overflow") return "CONTEXT_WINDOW_EXCEEDED";
	if (kind === "rate_limited") return "RISK_CHALLENGE";
	if (kind === "quota_exhausted") return "RATE_LIMIT";
	if (kind === "content_blocked") return "CONTENT_BLOCKED";
	if (kind === "project_rejected") return "PROJECT_REJECTED";
	if (kind === "network") return retryable ? "TIMEOUT" : "SERVER";
	return "SERVER";
}
/**
* Forget a session the server has rejected.
*
* Both the in-memory copy and the sealed one on disk: the sealed session has no
* TTL (its real deadline is the server's, not a local clock), so leaving it in
* place would hand the rejected cookie back on every later request — with the
* card still showing a signed-in account, which makes the user's fix (「重新登录」)
* look like it did nothing.
*/
function revokeSession() {
	revokeActiveAccountSession();
	invalidateCredentialCache();
	clearCredentialCache();
	invalidateRenewals();
}
/**
* How long a COLD quota read may hold up a turn.
*
* The quota summary endpoint is a convenience check, not a gate the upstream
* needs: Doubao rejects an exhausted turn itself. But the read used to be
* awaited with its full 10-second deadline, so the first turn after a cold
* cache — a fresh host, or five minutes idle — waited up to ten seconds before
* the first byte of the prompt even left, for an answer it almost never needs.
*
* The read still STARTS: it fills the 5-minute cache for the turns that follow.
* Only the wait is bounded, and a cached reading (the normal case) resolves
* immediately, so the truthful "quota exhausted" refusal is preserved.
*/
const QUOTA_GATE_BUDGET_MS = 1500;
/** Total attempts for one turn, including the first: 1 + up to 2 account switches. */
const MAX_ACCOUNT_ATTEMPTS = 3;
async function quotaGate(options = {}, budgetMs = QUOTA_GATE_BUDGET_MS) {
	const read = fetchQuota(options);
	let timer;
	const budget = new Promise((resolve) => {
		timer = setTimeout(() => resolve(void 0), budgetMs);
		timer.unref?.();
	});
	try {
		return await Promise.race([read, budget]);
	} finally {
		if (timer !== void 0) clearTimeout(timer);
	}
}
/**
* The accounts this turn may use.
*
* Falls back to the injected resolver so tests and CLI probes that never touch
* the registry keep their single-account behaviour. The active account is
* first; only healthy pool members follow (see `accountCandidates`).
*/
function turnAccountRoster(resolveCredentials) {
	const roster = accountCandidates();
	if (roster.length > 0) return roster;
	const credentials = resolveCredentials();
	return credentials.ok ? [{
		id: "active",
		label: "当前账号",
		credentials
	}] : [];
}
/**
* Pick the first account with headroom.
*
* The gate used to read one account's cached quota. With a pool it must ask in
* order: the active account's memo first (cheap), then the other pool members,
* and only give up when every one reports exhausted. A switch is persisted so
* the next turn starts where this one succeeded.
*/
async function pickTurnAccount(roster, autoSwitch) {
	const choice = preferAccount(roster);
	if (choice === void 0) throw new Error("empty account roster");
	let picked = choice.account;
	if (choice.allCooling && process.env.DSH_DOUBAO_DEBUG_PLAN === "1") process.stderr.write(`[rotate] every account is cooling; reusing ${picked.id}\n`);
	if (autoSwitch && roster.length > 1 && peekQuota(void 0, picked.id)?.exhausted === true) {
		const candidate = roster.slice(1).find((entry) => peekQuota(void 0, entry.id)?.exhausted !== true);
		if (candidate !== void 0) picked = candidate;
	}
	let quota = peekQuota(void 0, picked.id) ?? await quotaGate({
		accountId: picked.id,
		credentials: picked.credentials
	});
	if (quota?.exhausted === true && autoSwitch) for (const candidate of roster) {
		if (candidate.id === picked.id) continue;
		const next = await quotaGate({
			accountId: candidate.id,
			credentials: candidate.credentials
		});
		if (next?.exhausted !== true) {
			picked = candidate;
			quota = next;
			break;
		}
	}
	if (picked.id !== "active" && picked.id !== activeAccountId()) setActiveAccount(picked.id, "auto");
	return {
		picked,
		quota
	};
}
/**
* Move to the next pool account after a failure that another account may not hit.
*
* Three gates, in this order:
*
*   1. NOTHING VISIBLE went out. Once reasoning or prose has streamed, replaying
*      the turn elsewhere would duplicate it in the client, so a late failure is
*      always terminal for the turn.
*   2. NOT ACCEPTED server-side. A turn the server already owns must not be
*      abandoned — the thread exists and would keep generating.
*   3. The failure says something about the ACCOUNT rather than the request.
*      See `rotationFor`: a dead socket, a missing task runtime, an oversized
*      body or moderated wording fails identically on every account.
*
* The previous revision only rotated on `quota_exhausted`, which left a spent
* session (401) and a risk-control block (403) failing the turn while healthy
* pool members sat idle.
*/
function switchAccountForRetry(accounting, error, attempt, progress = {}) {
	if (progress.output || progress.started || !(error instanceof DoubaoUpstreamError)) return false;
	const kind = classifyDoubaoFailure(error);
	const verdict = rotationFor(kind);
	if (accounting.accountId !== void 0) markAccountUnhealthy(accounting.accountId, kind);
	if (!verdict.rotate || attempt + 1 >= MAX_ACCOUNT_ATTEMPTS) return false;
	const next = nextAccountCandidate(accounting.accountCandidates ?? [], accounting.accountId);
	if (next === void 0) return false;
	accounting.credentials = next.credentials;
	accounting.accountId = next.id;
	if (verdict.persist) setActiveAccount(next.id, "auto");
	return true;
}
function createDoubaoShim(options = {}) {
	const resolveCredentials = options.resolveCredentials ?? loadDoubaoCredentials;
	/**
	* Doubao conversation ids by transcript opening.
	*
	* The Harness resends the whole transcript every turn, so continuity has to be
	* inferred; see `doubao-session.ts` for the rule and why it is conservative.
	* Persisted to `~/.dsh/doubao-conversation-bindings.json` with a transcript
	* prefix hash, so a host restart continues the same server-side thread
	* instead of opening a new one and re-uploading the whole transcript.
	*/
	const sessions = new ConversationStore(SESSION_TTL_MS, 256, conversationBindingsPath());
	const statsTracker = options.stats ?? new DoubaoStatsTracker();
	/**
	* Circuit valve: consecutive upstream failures per conversation.
	*
	* While a conversation is in cooldown NO request leaves the process — no
	* server-side turn can start, so a retry loop can never re-trigger
	* generation and burn quota. Cleared by the next successful turn.
	*/
	const recentFailures = /* @__PURE__ */ new Map();
	const CIRCUIT_FAILURES = 3;
	const CIRCUIT_COOLDOWN_MS = 6e4;
	const bumpFailure = (key) => {
		const prev = recentFailures.get(key);
		const count = (prev?.count ?? 0) + 1;
		const until = count >= CIRCUIT_FAILURES ? Date.now() + CIRCUIT_COOLDOWN_MS : prev?.until ?? 0;
		if (recentFailures.size >= 256 && !recentFailures.has(key)) {
			const oldest = recentFailures.keys().next().value;
			if (oldest !== void 0) recentFailures.delete(oldest);
		}
		recentFailures.set(key, {
			count,
			until
		});
	};
	/** Prompt-level tool calling; ON by default so Doubao can drive local tools. */
	const emulationOn = options.toolEmulation ?? (() => true);
	/** 项目落点；未配置时返回 undefined，整套逻辑直接短路。 */
	const projectTargetOn = options.projectId ?? (() => void 0);
	/** 只配了名字时的解析来源；与 projectId 互斥，id 优先。 */
	const projectNameOn = options.projectName ?? (() => void 0);
	/**
	* How long a name→id resolution is trusted.
	*
	* The list call costs one round trip; doing it per turn would put a项目请求 in
	* front of every reply. Ten minutes is long enough to cover a work session and
	* short enough that a project renamed/deleted in the Doubao UI repairs itself.
	*/
	const PROJECT_NAME_TTL_MS = 6e5;
	let resolvedProject;
	/**
	* The configured id the server has rejected as belonging to somebody else.
	*
	* `projectId` is a per-account handle: it stays valid across restarts, but a
	* sign-in to a DIFFERENT Doubao account (or a deleted project) turns it into an
	* id this account cannot open. Trusting it forever means every turn fails with
	* 712017004 forever, so a rejection demotes it for this process and the name
	* path takes over until a restart re-reads the config.
	*/
	const rejectedProjectIds = /* @__PURE__ */ new Set();
	/** One in-flight resolution per name, so concurrent turns do not create twice. */
	let resolving;
	/**
	* Resolve the project a NEW conversation must be born in.
	*
	* A configured id wins (no guessing, no network). Only a bare name needs a
	* lookup — and creates the project on first use, so "配置即生效".
	* Never throws: a failed resolution means this turn simply starts outside a
	* project, which is visible in the UI, not a reason to fail the reply.
	*/
	const resolveProjectBinding = async () => {
		const configured = projectTargetOn();
		const fixed = configured !== void 0 && !rejectedProjectIds.has(configured) ? configured : void 0;
		if (fixed !== void 0) {
			const hint = projectNameOn();
			return hint === void 0 ? { projectId: fixed } : {
				projectId: fixed,
				projectName: hint
			};
		}
		const name = projectNameOn();
		if (name === void 0) return void 0;
		if (resolvedProject !== void 0 && resolvedProject.projectName === name && Date.now() - resolvedProject.at < PROJECT_NAME_TTL_MS) return {
			projectId: resolvedProject.projectId,
			projectName: name
		};
		if (resolving !== void 0 && resolving.name === name) return await resolving.promise;
		let credentials;
		try {
			credentials = resolveCredentials();
		} catch {
			return;
		}
		if (!credentials.ok) return void 0;
		const promise = ensureProject(credentials, name).then(({ project }) => {
			resolvedProject = {
				projectName: name,
				projectId: project.projectId,
				at: Date.now()
			};
			return {
				projectId: project.projectId,
				projectName: name
			};
		}).catch((error) => {
			if (process.env.DSH_DOUBAO_DEBUG_PLAN === "1") process.stderr.write(`[project] 解析项目「${name}」失败: ${String(error)}\n`);
		}).finally(() => {
			if (resolving?.promise === promise) resolving = void 0;
		});
		resolving = {
			name,
			promise
		};
		return await promise;
	};
	/**
	* Synchronous view for a turn that is about to start.
	*
	* A configured id is always ready. A name-only setup is pre-resolved at
	* startup; if the very first turn beats that round trip, it starts outside the
	* project instead of blocking the reply — the next turn lands correctly.
	*/
	const currentProjectBinding = () => {
		const configured = projectTargetOn();
		const fixed = configured !== void 0 && !rejectedProjectIds.has(configured) ? configured : void 0;
		if (fixed !== void 0) {
			const hint = projectNameOn();
			return hint === void 0 ? { projectId: fixed } : {
				projectId: fixed,
				projectName: hint
			};
		}
		const name = projectNameOn();
		if (name === void 0) return void 0;
		if (resolvedProject !== void 0 && resolvedProject.projectName === name) {
			if (Date.now() - resolvedProject.at >= PROJECT_NAME_TTL_MS) resolveProjectBinding();
			return {
				projectId: resolvedProject.projectId,
				projectName: name
			};
		}
		resolveProjectBinding();
	};
	/**
	* Retire the configured id after the server refused it.
	*
	* Only a 712017004 refusal is grounds for demoting the id. That code is the
	* constraint-violation family this codebase already documents for project
	* boundaries (`doubao-upstream.ts`, the move endpoint, measured 2026-11-29);
	* the quota, network and risk classes describe the account or the turn and
	* must NOT demote it, or a single 710022004 would silently move every later
	* conversation out of a project that is perfectly fine.
	*
	* This does NOT rescue the turn that failed -- that one is already lost by the
	* time the caller sees the error. It buys the NEXT turn: a process that keeps
	* re-sending tenant A's id on tenant B's cookie fails every time, so the id is
	* dropped and the name path resolves it inside the account that is actually
	* signed in. Returns true only on that first transition, so callers can tell
	* the one demotion apart from later recurrences.
	*/
	const retireProjectBinding = (projectId) => {
		if (projectId === void 0) return false;
		if (rejectedProjectIds.has(projectId)) return false;
		rejectedProjectIds.add(projectId);
		const fallback = projectNameOn();
		process.stderr.write(fallback === void 0 ? `[project] 服务端拒绝项目 ${projectId}（712017004），未配置 projectName，后续新会话将不归属项目\n` : `[project] 服务端拒绝项目 ${projectId}（712017004），后续新会话改用项目名「${fallback}」解析\n`);
		return true;
	};
	/** Spread into upstream request options: only new conversations carry it. */
	const projectOption = () => {
		const binding = currentProjectBinding();
		return binding === void 0 ? {} : { project: binding };
	};
	resolveProjectBinding();
	const SHARED_SECRET = randomBytes(32).toString("base64url");
	/** Constant-time bearer check; absent or mismatched bearers are rejected. */
	function bearerOk(req) {
		const header = req.headers.authorization;
		if (typeof header !== "string") return false;
		const match = /^Bearer\s+(.+)$/i.exec(header.trim());
		if (match === null) return false;
		const presented = match[1];
		const a = Buffer.from(presented);
		const b = Buffer.from(SHARED_SECRET);
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	}
	/** Drain an oversized upload so the caller still receives the HTTP 413. */
	async function readRequestJson(req, res) {
		const chunks = [];
		let size = 0;
		try {
			for await (const incoming of req) {
				if (size > MAX_BODY_BYTES) continue;
				const chunk = Buffer.isBuffer(incoming) ? incoming : Buffer.from(incoming);
				size += chunk.length;
				if (size > MAX_BODY_BYTES) chunks.length = 0;
				else chunks.push(chunk);
			}
		} catch (error) {
			if (req.destroyed || res.destroyed) return void 0;
			throw error;
		}
		if (res.destroyed || !req.complete) return void 0;
		if (size > MAX_BODY_BYTES) {
			writeOpenAIError(res, 413, "payload_too_large", "request body exceeds the size limit");
			return;
		}
		try {
			return { value: JSON.parse(Buffer.concat(chunks, size).toString("utf8")) };
		} catch {
			writeOpenAIError(res, 400, "invalid_request", "request body is not valid JSON");
			return;
		}
	}
	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			try {
				writeFailure(res, error);
			} catch {}
		});
	});
	/**
	* Keep the loopback connection alive across turns.
	*
	* Node's default `keepAliveTimeout` is 5 seconds, and pi-ai's OpenAI client
	* keeps its own idle sockets for longer. The mismatch means a conversation
	* with a natural pause between turns threw away a working connection and paid
	* a fresh TCP handshake (and, on this loopback shim, a fresh server-side
	* accept) on the next request. 65s outlives a normal thinking pause, and
	* `headersTimeout` rides one second above it so a half-sent request cannot
	* hold the socket longer than the keep-alive window it belongs to.
	*/
	server.keepAliveTimeout = 65e3;
	server.headersTimeout = 66e3;
	server.requestTimeout = 6e4;
	/**
	* Bind, loopback only.
	*
	* An ephemeral port is what the chat half has always used: pi-ai is in this
	* process and learns the port from `baseUrl()`. A configured port additionally
	* lets an EXTERNAL image client name the endpoint once. A preferred port that
	* another process already holds falls back to an ephemeral one and says so on
	* stderr — the chat provider must not fail to start because of it.
	*/
	const preferredPort = options.imagegenPort?.();
	let bindFallbackTried = false;
	let settled = false;
	const ready = new Promise((resolve, reject) => {
		server.on("listening", () => {
			if (settled) return;
			settled = true;
			resolve();
		});
		server.on("error", (error) => {
			if (!bindFallbackTried && preferredPort !== void 0 && error.code === "EADDRINUSE") {
				bindFallbackTried = true;
				process.stderr.write(`[imagegen] 首选端口 ${preferredPort} 已被占用，改用随机端口；生图端点仍然可用，请把实际端口填进调用方设置。\n`);
				server.listen(0, "127.0.0.1");
				return;
			}
			if (!settled) reject(error);
		});
	});
	server.listen(preferredPort ?? 0, "127.0.0.1");
	const baseUrl = async () => {
		await ready.catch(() => {});
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("doubao shim has no listening address");
		return `http://127.0.0.1:${address.port}`;
	};
	/** Translate one Doubao failure into the OpenAI error envelope pi-ai expects. */
	function writeFailure(res, error) {
		if (res.writableEnded || res.destroyed) return;
		if (error instanceof DoubaoRequestTimeoutError && !res.headersSent) {
			res.setHeader("x-should-retry", "false");
			writeOpenAIError(res, 504, "timeout", error.message);
			return;
		}
		const kind = error instanceof DoubaoUpstreamError ? classifyDoubaoFailure(error) : "network";
		const message = error?.message ?? "Doubao upstream failed";
		const status = KIND_STATUS[kind];
		const retryable = isRetryableFailure(error);
		if (!res.headersSent) res.setHeader("x-should-retry", retryable ? "true" : "false");
		writeOpenAIError(res, status, errorCodeFor(kind, retryable), message);
	}
	/** Stream a completion as OpenAI SSE chunks. */
	/**
	* Stream one completion back as OpenAI-shaped SSE chunks.
	*
	* `parsed` is needed for the model and thinking level: the prompt alone says
	* nothing about which of them the caller picked.
	*
	* `emulate` switches the reply handling: the tool fence is parsed out of the
	* turn before anything reaches the client, because a call is only knowable
	* once its JSON is complete. What does NOT have to wait is the prose in front
	* of the fence: it is forwarded as it arrives, holding back only a
	* {@link FENCE_HOLD_CHARS} tail that could still become a fence opener. See
	* `doubao-live-text.ts`; an emulated turn measured ~11.5 s, and an empty
	* bubble for that long is the plugin's worst interaction cost.
	*/
	/**
	* Rebuild a turn so a DIFFERENT account can serve it.
	*
	* A conversation id is issued by one account and is not portable. Handing it to
	* another account either fails as 710020202 or lands in a thread that account
	* never opened — and the delta prompt is equally account-bound, because a delta
	* only means anything against a thread the receiving account already holds. So a
	* failover retry resends the FULL transcript as a fresh conversation.
	*
	* Rollback is untouched: the `710020202` path on the same account keeps its
	* cheap one-turn re-upload, since there the thread is still the right one.
	*/
	function freshTurnFor(parsed, contractText) {
		const messages = parsed.messages ?? [];
		if (isImageModel(parsed.model)) return buildImagePrompt(messages, messages);
		const { prompt = "" } = fitPromptToByteBudget(messages, contractText);
		return prompt === "" ? "" : `${prompt}${contractText}`;
	}
	/**
	* Drop the thread a failing account opened; see {@link freshTurnFor}.
	*
	* Typed against the CALL SITE's literal rather than `ChatRequestOptions`, whose
	* fields are all optional: narrowing to the loose type lost the required
	* `signal` and the retry would have gone out without cancellation.
	*/
	function withoutThread(options) {
		const rest = { ...options };
		delete rest.conversationId;
		delete rest.continueConversation;
		return rest;
	}
	/**
	* Bind a server-side turn to the credential that actually opened it.
	*
	* The active account can change during failover (risk rotation deliberately
	* does not persist that change), so looking credentials up again at abort time
	* can stop account A while account B owns the live generation. Capturing the
	* credential with the ACK keeps break_stream_msg on the same session.
	*/
	function createTurnStopper() {
		let turnIds = {};
		let turnCredentials;
		let stoppedTurnKey;
		return {
			onTurnIds(ids, credentials) {
				if (ids.conversationId !== void 0) turnIds.conversationId = ids.conversationId;
				if (ids.questionId !== void 0) turnIds.questionId = ids.questionId;
				turnCredentials = credentials;
			},
			hasTurn: () => turnIds.questionId !== void 0 || turnIds.conversationId !== void 0,
			reset() {
				turnIds = {};
				turnCredentials = void 0;
			},
			stop(reason) {
				const { conversationId, questionId } = turnIds;
				if (conversationId === void 0 || questionId === void 0) return;
				const key = `${conversationId}:${questionId}`;
				if (stoppedTurnKey === key) return;
				stoppedTurnKey = key;
				const credentials = turnCredentials;
				if (credentials?.ok !== true) return;
				stopGeneration(credentials, {
					conversationId,
					questionId
				}).catch((error) => {
					if (process.env.DSH_DOUBAO_DEBUG_PLAN === "1") process.stderr.write(`[plan] stop-generation(${reason}) failed: ${String(error)}\n`);
				});
			}
		};
	}
	/**
	* One `POST /v1/images/generations` turn, start to finish.
	*
	* WHY IT LOOKS LIKE THE CHAT TURN. It IS the same turn: Doubao's 「生图」 is a
	* chat turn that runs under the `imageGen` skill and answers with a creation
	* block. Only the envelope differs — `{prompt, n, size}` in, `data[].b64_json`
	* out — so everything the chat path has earned (account pool, quota gate, the
	* circuit valve that stops a retry loop from burning generation quota, the
	* per-turn stop request, the statistics) is reused rather than re-implemented.
	*
	* Each upstream turn can return a set of images. Request another turn only
	* when the caller still needs more images.
	*
	* WHAT `size` DOES. Nothing upstream — Doubao's skill takes no dimension
	* parameter, so the picture comes back at whatever size Seedream chose and the
	* real dimensions are reported. The request's `size` is echoed with
	* `size_applied: false` instead of being silently ignored or faked with a
	* client-side resize.
	*/
	async function imagesCompletion(req, res) {
		const token = options.imagegenToken?.();
		if (token === void 0 || token === "") {
			writeOpenAIError(res, 404, "not_found", "豆包生图端点未开启：请在插件设置里填写 imagegenToken（任意非空字符串）");
			return;
		}
		if (!imagegenTokenOk(req.headers.authorization, token)) {
			writeOpenAIError(res, 401, "unauthorized", "missing or invalid Authorization bearer");
			return;
		}
		if (!isJsonContentType(req)) {
			writeOpenAIError(res, 415, "unsupported_media_type", "image requests must be application/json");
			return;
		}
		const resolved = resolveCredentials();
		const roster = turnAccountRoster(() => resolved);
		if (roster.length === 0) {
			writeOpenAIError(res, 401, "session_dead", resolved.reason ?? "Doubao is not signed in");
			return;
		}
		const body = await readRequestJson(req, res);
		if (body === void 0) return;
		const parsed = parseImagesBody(body.value);
		if ("status" in parsed) {
			writeOpenAIError(res, parsed.status, parsed.code, parsed.message);
			return;
		}
		const prompt = parsed.prompt ?? buildImagePrompt(parsed.messages ?? [], parsed.messages ?? []);
		const invalid = validPrompt(prompt);
		if (invalid !== void 0) {
			writeOpenAIError(res, invalid.status, invalid.code, invalid.message);
			return;
		}
		const accountSwitching = autoSwitchEnabled() && roster.length > 1;
		const { picked, quota } = await pickTurnAccount(roster, accountSwitching);
		if (res.destroyed) return;
		if (quota?.exhausted === true) {
			writeOpenAIError(res, 429, "quota_exhausted", accountSwitching ? "账号池里的豆包账号额度都已用尽。请等待额度窗口重置，或在豆包客户端中查看额度状态。" : "豆包额度已用尽。请等待额度窗口重置，或在豆包客户端中查看额度状态。");
			return;
		}
		/**
		* Circuit valve, keyed for this endpoint.
		*
		* The chat valve keys per conversation because a failing thread is the thing
		* being retried. An image request has no thread, so the key is the endpoint
		* itself: three consecutive failures pause image turns for the cooldown,
		* which is the whole point — a caller retrying in a loop otherwise re-triggers
		* generation and burns quota on answers it never receives.
		*/
		const circuitKey = "imagegen";
		const cooldown = recentFailures.get(circuitKey);
		if (cooldown !== void 0 && cooldown.count >= CIRCUIT_FAILURES && Date.now() < cooldown.until) {
			const waitSec = Math.ceil((cooldown.until - Date.now()) / 1e3);
			writeOpenAIError(res, 429, "RATE_LIMIT", `豆包生图已连续失败 ${cooldown.count} 次，暂停发送 ${waitSec} 秒以避免继续消耗积分；稍后重试即可。`);
			return;
		}
		const { signal, onActivity, clientGone, abortUpstream, release } = createRequestLifecycle(res);
		const startedAt = Date.now();
		const accountState = {
			credentials: picked.credentials,
			accountId: picked.id,
			accountCandidates: accountSwitching ? roster : [picked]
		};
		const stopper = createTurnStopper();
		signal.addEventListener("abort", () => stopper.stop("abandoned-images"), { once: true });
		const data = [];
		try {
			while (data.length < parsed.n) {
				onActivity();
				let result;
				for (let attempt = 0;; attempt += 1) {
					signal.throwIfAborted();
					try {
						result = await chat(prompt, {
							modelKey: "0",
							skill: "imageGen",
							deepThink: false,
							credentials: accountState.credentials,
							signal,
							callbacks: {
								onText: onActivity,
								onTurnIds: (ids) => stopper.onTurnIds(ids, accountState.credentials)
							}
						});
						break;
					} catch (error) {
						signal.throwIfAborted();
						if (!switchAccountForRetry(accountState, error, attempt, { started: stopper.hasTurn() })) throw error;
					}
				}
				signal.throwIfAborted();
				stopper.reset();
				if (result.images.length === 0) {
					const hint = result.text.slice(0, 160);
					throw new Error(`豆包没有返回图片${hint === "" ? "" : `：${hint}`}`);
				}
				for (const image of result.images) {
					if (data.length >= parsed.n) break;
					const { bytes, mimeType } = await downloadImageBytes(image.url, { signal });
					signal.throwIfAborted();
					data.push(imageToDataItem(image, bytes, mimeType));
					onActivity();
				}
			}
		} catch (error) {
			if (clientGone()) return;
			const failure = signal.aborted ? signal.reason : error;
			statsTracker.recordFailure({
				model: DOUBAO_IMAGE_MODEL_ID,
				durationMs: Math.max(0, Date.now() - startedAt)
			});
			abortUpstream(failure instanceof Error ? failure : void 0);
			if (failure instanceof DoubaoUpstreamError) bumpFailure(circuitKey);
			if (failure instanceof ImagegenDownloadError) writeOpenAIError(res, failure.kindHint === "timeout" ? 504 : 502, failure.kindHint === "timeout" ? "timeout" : "upstream_error", failure.message);
			else if (failure instanceof DoubaoUpstreamError || failure instanceof DoubaoRequestTimeoutError) writeFailure(res, failure);
			else writeOpenAIError(res, 502, "upstream_error", failure instanceof Error ? failure.message : String(failure));
			return;
		} finally {
			release();
		}
		recentFailures.delete(circuitKey);
		clearAccountCooldown(accountState.accountId);
		const completedAt = Date.now();
		const usage = resolveChatUsage({
			messages: [{
				role: "user",
				content: prompt
			}],
			answerText: ""
		});
		statsTracker.recordSuccess({
			model: DOUBAO_IMAGE_MODEL_ID,
			stream: false,
			continuation: false,
			usage,
			ttftMs: null,
			durationMs: Math.max(0, completedAt - startedAt),
			decodeMs: 0,
			now: completedAt
		});
		writeJson(res, 200, {
			created: Math.floor(completedAt / 1e3),
			data,
			model: parsed.model ?? "image-gen",
			...parsed.size === void 0 ? {} : {
				size: parsed.size,
				size_applied: false
			}
		});
	}
	async function streamCompletion(res, prompt, parsed, upstreamOptions, remember, forget, emulate, lifecycle, accounting) {
		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache",
			connection: "keep-alive"
		});
		res.socket?.setNoDelay(true);
		const sink = createStreamSink(res, { onOverflow: (error) => lifecycle.abortUpstream(error) });
		const chunkId = `doubao-${randomBytes(8).toString("hex")}`;
		const created = Math.floor(Date.now() / 1e3);
		const chatStartedAt = Date.now();
		let firstTokenAt = null;
		const markFirstToken = () => {
			if (firstTokenAt === null) firstTokenAt = Date.now();
		};
		/**
		* Whether the client has been sent anything it cannot be asked to un-see.
		*
		* Distinct from `firstTokenAt`, which is a latency measurement and fires on
		* ANY non-empty delta including private reasoning. The 710020202 fallback
		* re-issues the turn as a fresh conversation, which is only safe while the
		* client still has nothing from this one. Reasoning does not count: it is a
		* separate `reasoning_content` field. Emulated turns now stream their prose
		* too, so a fence-free emulated answer is in the same position as a
		* plain one — a 710020202 rejection arrives before the first token anyway,
		* which is the only moment the re-issue can still be used.
		*/
		let visibleContentSent = false;
		/** Any byte from upstream (reasoning included) — a switch after this is unsafe. */
		let sawUpstreamOutput = false;
		const sendRaw = (payload) => {
			sink.write(`data: ${JSON.stringify(payload)}\n\n`);
		};
		const sendChunk = (payload) => {
			sendRaw({
				id: chunkId,
				object: "chat.completion.chunk",
				created,
				model: accounting.modelId,
				...payload
			});
		};
		let roleSent = false;
		/** First chunk an OpenAI client reads; sending it immediately opens the bubble. */
		const sendRole = () => {
			if (roleSent) return;
			roleSent = true;
			sendChunk({ choices: [{
				index: 0,
				delta: { role: "assistant" },
				finish_reason: null
			}] });
		};
		sendRole();
		let notifyRaw = "";
		let chunkRaw = "";
		let liveRaw = "";
		/** What the client has actually been given as `content`. */
		let streamedText = "";
		/** Text released by the fence rule but not yet known to be safe. */
		let pendingText = "";
		/** A fence opener has been seen: the rest belongs to the parser, not the client. */
		let fenceStarted = false;
		/**
		* `SSE_ACK` has answered, i.e. the thread accepted this turn.
		*
		* Live prose is held until then: a stale continuation id is rejected with
		* 710020202 BEFORE the ack, and the fallback re-issues the turn as a fresh
		* conversation — which is only possible while the client has seen no text.
		* An ack costs ~120 ms, so gating on it keeps the fallback intact without
		* giving up the streaming.
		*/
		let turnAccepted = false;
		const emitContent = (text) => {
			if (text === "") return;
			const out = streamedText === "" ? text.replace(/^\s+/, "") : text;
			if (out === "") return;
			markFirstToken();
			visibleContentSent = true;
			streamedText += out;
			sendRole();
			sendChunk({ choices: [{
				index: 0,
				delta: { content: out },
				finish_reason: null
			}] });
		};
		/** Release everything the fence rule considers safe right now. */
		const flushEmulatedText = () => {
			if (fenceStarted) return;
			const released = releaseText(pendingText);
			emitContent(released.emit);
			fenceStarted = released.fenced;
			if (!fenceStarted) pendingText = released.rest;
		};
		/** Feed one upstream piece into the live path of an emulated turn. */
		const acceptEmulatedText = (delta, source) => {
			if (source === "notify") notifyRaw += delta;
			else chunkRaw += delta;
			const raw = assembleReplyText(notifyRaw, chunkRaw);
			const fresh = raw.startsWith(liveRaw) ? raw.slice(liveRaw.length) : "";
			liveRaw = raw;
			if (fresh === "" || fenceStarted) return;
			pendingText += fresh;
			if (turnAccepted) flushEmulatedText();
			else fenceStarted = releaseText(pendingText).fenced;
		};
		const stopper = createTurnStopper();
		const stopActiveTurn = stopper.stop;
		lifecycle.signal.addEventListener("abort", () => stopActiveTurn("abandoned"), { once: true });
		const callbacks = {
			onThinking: (delta) => {
				lifecycle.onActivity();
				if (delta !== "") {
					sawUpstreamOutput = true;
					markFirstToken();
				}
				sendRole();
				sendChunk({ choices: [{
					index: 0,
					delta: { reasoning_content: delta },
					finish_reason: null
				}] });
			},
			onText: (delta, source) => {
				lifecycle.onActivity();
				if (delta !== "") sawUpstreamOutput = true;
				if (emulate) {
					acceptEmulatedText(delta, source);
					return;
				}
				if (delta === "") return;
				emitContent(delta);
			},
			onTurnIds: (ids) => {
				stopper.onTurnIds(ids, accounting.credentials);
				if (!turnAccepted && (ids.conversationId !== void 0 || ids.questionId !== void 0)) {
					turnAccepted = true;
					flushEmulatedText();
				}
			}
		};
		let attemptPrompt = prompt;
		let attemptOptions = upstreamOptions;
		let result;
		try {
			for (let attempt = 0;; attempt += 1) try {
				result = await chat(attemptPrompt, {
					...attemptOptions,
					signal: lifecycle.signal,
					callbacks,
					credentials: accounting.credentials
				});
				break;
			} catch (error) {
				lifecycle.signal.throwIfAborted();
				if (switchAccountForRetry(accounting, error, attempt, {
					started: turnAccepted,
					output: sawUpstreamOutput
				})) {
					attemptOptions = withoutThread(attemptOptions);
					attemptPrompt = freshTurnFor(parsed, accounting.emulatedContractText);
					accounting.isContinuationTurn = false;
					accounting.cachedPrefixMessages = 0;
					continue;
				}
				if (!accounting.isContinuationTurn || !isInvalidParamFailure(error) || visibleContentSent) throw overflowIfOversized(error, prompt);
				forget();
				stopActiveTurn("fallback-reissue");
				stopper.reset();
				accounting.isContinuationTurn = false;
				accounting.cachedPrefixMessages = 0;
				if (process.env.DSH_DOUBAO_DEBUG_PLAN === "1") process.stderr.write("[plan] continuation rejected (710020202); re-issuing as fresh conversation\\n");
				try {
					result = await chat(freshTurnFor(parsed, accounting.emulatedContractText), {
						...withoutThread(attemptOptions),
						signal: lifecycle.signal,
						callbacks,
						credentials: accounting.credentials
					});
				} catch (retryError) {
					throw isInvalidParamFailure(retryError) ? overflowIfOversized(retryError, prompt) : retryError;
				}
				break;
			}
			remember(result.conversationId);
			sendRole();
			let finishReason = "stop";
			let visibleAnswerText = result.text;
			let calls = [];
			if (emulate) {
				const parsedCalls = parseToolCalls(result.text, parsed.tools ?? []);
				calls = [...parsedCalls.calls, ...result.toolCalls ?? []];
				visibleAnswerText = parsedCalls.text;
				const remainder = unsentRemainder(parsedCalls.text, streamedText);
				const tail = remainderSeparator(remainder, streamedText, fenceStarted) + remainder;
				if (tail !== "") emitContent(tail);
				if (streamedText === "" && calls.length > 0) {
					markFirstToken();
					visibleContentSent = true;
					streamedText = " ";
					sendRole();
					sendChunk({ choices: [{
						index: 0,
						delta: { content: " " },
						finish_reason: null
					}] });
				}
				calls.forEach((call, index) => {
					sendChunk({ choices: [{
						index: 0,
						delta: { tool_calls: [{
							index,
							id: call.id,
							type: "function",
							function: {
								name: call.name,
								arguments: call.arguments
							}
						}] },
						finish_reason: null
					}] });
				});
				if (calls.length > 0) finishReason = "tool_calls";
			}
			const markdown = await imageMarkdownLocal(result.images, { signal: lifecycle.signal });
			lifecycle.signal.throwIfAborted();
			if (markdown !== "") {
				markFirstToken();
				sendChunk({ choices: [{
					index: 0,
					delta: { content: `\n\n${markdown}` },
					finish_reason: null
				}] });
			}
			sendChunk({ choices: [{
				index: 0,
				delta: {},
				finish_reason: finishReason
			}] });
			const completedAt = Date.now();
			const answerForUsage = [visibleAnswerText, markdown].filter((part) => part !== "").join("\n\n");
			const usage = resolveChatUsage({
				messages: parsed.messages ?? [],
				...parsed.tools !== void 0 ? { tools: parsed.tools } : {},
				...accounting.emulatedContractText !== "" ? { emulatedContractText: accounting.emulatedContractText } : {},
				cachedPrefixMessages: accounting.cachedPrefixMessages,
				answerText: answerForUsage,
				...result.reasoningText !== void 0 ? { reasoningText: result.reasoningText } : {},
				...calls.length > 0 ? { toolCalls: calls } : {}
			});
			const ttftMs = firstTokenAt === null ? null : Math.max(0, firstTokenAt - chatStartedAt);
			const decodeMs = firstTokenAt === null ? 0 : Math.max(0, completedAt - firstTokenAt);
			const durationMs = Math.max(0, completedAt - chatStartedAt);
			clearAccountCooldown(accounting.accountId);
			statsTracker.recordSuccess({
				model: accounting.modelId,
				...accounting.sessionKey !== void 0 ? { sessionKey: accounting.sessionKey } : {},
				stream: true,
				continuation: accounting.isContinuationTurn,
				usage,
				ttftMs,
				durationMs,
				decodeMs,
				...result.telemetry?.contextWindowUsage !== void 0 ? { upstreamContextWindow: result.telemetry.contextWindowUsage } : {},
				...result.telemetry?.firstPacketCostMs !== void 0 ? { upstreamFirstPacketMs: result.telemetry.firstPacketCostMs } : {},
				...result.telemetry?.ackCostMs !== void 0 ? { upstreamAckMs: result.telemetry.ackCostMs } : {},
				now: completedAt
			});
			if (parsed.stream_options?.include_usage !== false) sendChunk({
				choices: [],
				usage: usage.openai
			});
			if (!res.writableEnded) {
				sink.write("data: [DONE]\n\n");
				sink.flush();
				res.end();
			}
		} catch (error) {
			statsTracker.recordFailure({
				model: accounting.modelId,
				durationMs: Math.max(0, Date.now() - chatStartedAt)
			});
			lifecycle.abortUpstream(error instanceof Error ? error : void 0);
			if (error instanceof DoubaoUpstreamError && accounting.sessionKey !== void 0) bumpFailure(accounting.sessionKey);
			const kind = error instanceof DoubaoUpstreamError ? classifyDoubaoFailure(error) : "network";
			if (kind === "session_dead") {
				forget();
				revokeSession();
			} else if (accounting.isContinuationTurn && isInvalidParamFailure(error)) forget();
			else if (isProjectRejectedFailure(error) && retireProjectBinding(upstreamOptions.project?.projectId)) {}
			if (lifecycle.clientGone()) return;
			sendRaw({ error: {
				message: error?.message ?? "Doubao upstream failed",
				type: errorCodeFor(kind, isRetryableFailure(error))
			} });
			if (!res.writableEnded && !res.destroyed) {
				sink.write("data: [DONE]\n\n");
				sink.flush();
				res.end();
			}
		}
	}
	async function handle(req, res) {
		try {
			if (!hostIsLoopback(req.headers.host)) {
				writeOpenAIError(res, 403, "host_not_allowed", "Host header must name the loopback interface");
				return;
			}
			if (!originIsLoopback(req.headers.origin)) {
				writeOpenAIError(res, 403, "origin_not_allowed", "Origin must be a loopback origin");
				return;
			}
			const url = req.url ?? "/";
			/**
			* `POST /v1/images/generations` — the OpenAI image endpoint, served by the
			* same Doubao session, account pool and quota gate as chat.
			*
			* Dispatched BEFORE `bearerOk` on purpose. That check compares against the
			* per-process `SHARED_SECRET`, a value that exists only inside this process
			* and is handed to pi-ai as its OpenAI apiKey. An EXTERNAL image client
			* cannot know it, so routing here first is what makes the endpoint usable
			* at all — the first version of this route put the check ahead of it and
			* every request came back 401. The endpoint carries its own gate instead:
			* a configured bearer (`imagegenToken`) or nothing at all.
			*/
			if (req.method === "POST" && (url === "/v1/images/generations" || url === "/v1/images")) {
				await imagesCompletion(req, res);
				return;
			}
			if (!bearerOk(req)) {
				writeOpenAIError(res, 401, "unauthorized", "missing or invalid Authorization bearer");
				return;
			}
			if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) {
				writeJson(res, 200, { ok: true });
				return;
			}
			if (req.method === "GET" && url.startsWith("/quota")) {
				const quota = await fetchQuota(options.resolveCredentials !== void 0 ? { credentials: resolveCredentials() } : {});
				const monthly = findWindow(quota, "monthly");
				writeJson(res, 200, {
					ok: true,
					plan: quota.plan ?? null,
					exhausted: quota.exhausted,
					available: remainingTotal(quota),
					windows: { monthly: monthly ? {
						usedPercent: monthly.usedPercent,
						remainingPercent: monthly.remainingPercent,
						resetsAt: monthly.resetsAt,
						resetsInMs: millisUntilReset(monthly)
					} : null },
					error: quota.error ?? null
				});
				return;
			}
			if (!(url.startsWith("/v1/chat/completions") || url === "/v1/chat/completions") || req.method !== "POST") {
				writeOpenAIError(res, 404, "not_found", "unsupported route");
				return;
			}
			if (!isJsonContentType(req)) {
				writeOpenAIError(res, 415, "unsupported_media_type", "chat requests must be application/json");
				return;
			}
			const resolved = resolveCredentials();
			const roster = turnAccountRoster(() => resolved);
			if (roster.length === 0) {
				writeOpenAIError(res, 401, "session_dead", resolved.reason ?? "Doubao is not signed in");
				return;
			}
			const body = await readRequestJson(req, res);
			if (body === void 0) return;
			if (!isInboundChatRequest(body.value)) {
				writeOpenAIError(res, 400, "invalid_request", "request body must contain valid chat messages and tools");
				return;
			}
			const parsed = body.value;
			const accountSwitching = autoSwitchEnabled() && roster.length > 1;
			const { picked, quota } = await pickTurnAccount(roster, accountSwitching);
			if (res.destroyed) return;
			const credentials = picked.credentials;
			const imageModel = isImageModel(parsed.model);
			const selectedOptions = requestOptions(parsed);
			if (quota?.exhausted === true) {
				writeOpenAIError(res, 429, "quota_exhausted", accountSwitching ? "账号池里的豆包账号额度都已用尽。请等待额度窗口重置，或在豆包客户端中查看额度状态。" : "豆包额度已用尽。请等待额度窗口重置，或在豆包客户端中查看额度状态。");
				return;
			}
			const sessionKey = sessionKeyOf(parsed.messages);
			const known = sessions.get(sessionKey, Date.now(), parsed.messages);
			const cooldown = sessionKey !== void 0 ? recentFailures.get(sessionKey) : void 0;
			if (cooldown !== void 0 && cooldown.count >= CIRCUIT_FAILURES && Date.now() < cooldown.until) {
				const waitSec = Math.ceil((cooldown.until - Date.now()) / 1e3);
				writeOpenAIError(res, 429, "RATE_LIMIT", `豆包已连续失败 ${cooldown.count} 次，暂停发送 ${waitSec} 秒以避免继续消耗积分；稍后重试即可。`);
				return;
			}
			const continuing = !browserRelayEnabled() && !imageModel && isContinuation(parsed.messages, known);
			/**
			* What to send.
			*
			* `+1` accounts for the ASSISTANT reply this turn will add to the thread:
			* the server stores both sides, while the inbound transcript we remember
			* ends at the user message. Without it the next turn would resend last
			* turn's answer as if it were new input.
			*/
			const delta = continuing ? continuationDelta(parsed.messages ?? [], known) : [];
			const useDelta = delta.length > 0;
			let isContinuationTurn = continuing && useDelta;
			const outgoing = useDelta ? delta : parsed.messages ?? [];
			const emulate = !imageModel && emulationOn() && (parsed.tools?.length ?? 0) > 0;
			const emulatedContractText = emulate ? buildToolContract(parsed.tools ?? []) : "";
			const fitted = imageModel ? {
				messages: outgoing,
				dropped: 0,
				truncated: false
			} : fitPromptToByteBudget(outgoing, emulatedContractText);
			if (fitted.dropped > 0 || fitted.truncated) process.stderr.write(`[fit] dropped=${fitted.dropped} truncated=${fitted.truncated} kept=${fitted.messages.length} contract=${Buffer.byteLength(emulatedContractText, "utf8")}B\n`);
			const promptBody = imageModel ? buildImagePrompt(parsed.messages ?? [], fitted.messages) : fitted.prompt ?? "";
			if (!promptBody) {
				writeOpenAIError(res, 400, "invalid_request", "no usable message content");
				return;
			}
			/**
			* Tool emulation: the declared tools become part of the PROMPT, because
			* Doubao ignores the real `tools` field outright (measured — it answered
			* with its own server-side search skill instead). Never append tool schemas
			* to image-generation prompts, or Doubao replies in text instead of drawing.
			*/
			const prompt = emulate ? `${promptBody}${emulatedContractText}` : promptBody;
			const { signal, onActivity, clientGone, abortUpstream } = createRequestLifecycle(res);
			const turnImages = lastUserImages(parsed.messages);
			const trace = turnImages.length ? createVisionTrace() : void 0;
			if (trace) {
				trace("images", turnImages.length);
				res.once("close", () => trace(res.writableFinished ? "finished" : "disconnected", res.statusCode));
			}
			if (turnImages.length > 0 && !accountSwitching) {
				const remaining = remainingRiskCooldown(credentials);
				if (remaining > 0) {
					writeOpenAIError(res, 400, "rate_limited", `豆包当前账号冷却中，约 ${Math.ceil(remaining / 6e4)} 分钟后再试。本次未上传图片。`);
					return;
				}
			}
			if (turnImages.length > 0 && !browserRelayAvailable()) {
				writeOpenAIError(res, 400, "invalid_request", IMAGE_UPLOAD_UNAVAILABLE);
				return;
			}
			let attachments = [];
			if (turnImages.length > 0) try {
				trace?.("upload");
				attachments = await uploadInboundImages(turnImages, { signal });
				trace?.("uploaded", attachments.length);
			} catch (error) {
				trace?.("upload-error");
				signal.throwIfAborted();
				writeOpenAIError(res, 502, "upstream_error", `${IMAGE_UPLOAD_UNAVAILABLE} (${error.message})`);
				return;
			}
			signal.throwIfAborted();
			const upstreamOptions = {
				...selectedOptions,
				taskOnly: selectedOptions.taskMode === true,
				...projectOption(),
				...options.resolveCredentials !== void 0 ? { credentials } : {},
				...attachments.length === 0 ? {} : {
					images: attachments,
					...trace ? { visionStage: trace } : {}
				},
				signal,
				...parsed.tools === void 0 ? {} : { declaredTools: parsed.tools },
				...isContinuationTurn && known !== void 0 ? {
					conversationId: known.conversationId,
					continueConversation: true
				} : {}
			};
			/** Record the thread id the server handed back, for the next turn. */
			const remember = (conversationId) => {
				if (sessionKey !== void 0) recentFailures.delete(sessionKey);
				if (!imageModel && conversationId !== void 0) sessions.remember(sessionKey, conversationId, (parsed.messages?.length ?? 0) + 1, Date.now(), parsed.messages);
			};
			if (process.env.DSH_DOUBAO_DEBUG_PLAN === "1") process.stderr.write(`[plan] continuation=${isContinuationTurn} messages=${parsed.messages?.length ?? 0} sending=${outgoing.length} chars=${prompt.length} conversation=${isContinuationTurn && known !== void 0 ? known.conversationId : "(new)"}\n`);
			const sent = findDoubaoModel(parsed.model);
			let cachedPrefixMessages = isContinuationTurn && known !== void 0 ? known.messageCount : 0;
			if (parsed.stream === false) {
				const chatStartedAt = Date.now();
				const accountState = {
					credentials,
					accountId: picked.id,
					accountCandidates: accountSwitching ? roster : [picked]
				};
				const stopper = createTurnStopper();
				const stopActiveTurn = stopper.stop;
				const turnCallbacks = {
					onEvent: onActivity,
					onTurnIds: (ids) => {
						stopper.onTurnIds(ids, accountState.credentials);
					}
				};
				signal.addEventListener("abort", () => stopActiveTurn("abandoned-nonstream"), { once: true });
				let attemptPrompt = prompt;
				let attemptOptions = upstreamOptions;
				let result;
				try {
					for (let attempt = 0;; attempt += 1) try {
						result = await chat(attemptPrompt, {
							...attemptOptions,
							credentials: accountState.credentials,
							callbacks: turnCallbacks
						});
						break;
					} catch (error) {
						signal.throwIfAborted();
						if (switchAccountForRetry(accountState, error, attempt, { started: stopper.hasTurn() })) {
							attemptOptions = withoutThread(attemptOptions);
							attemptPrompt = freshTurnFor(parsed, emulatedContractText);
							isContinuationTurn = false;
							cachedPrefixMessages = 0;
							continue;
						}
						if (!isContinuationTurn || !isInvalidParamFailure(error)) throw error;
						stopActiveTurn("fallback-reissue-nonstream");
						stopper.reset();
						sessions.forget(sessionKey);
						isContinuationTurn = false;
						cachedPrefixMessages = 0;
						if (process.env.DSH_DOUBAO_DEBUG_PLAN === "1") process.stderr.write("[plan] continuation rejected (710020202); re-issuing as fresh conversation\\n");
						result = await chat(freshTurnFor(parsed, emulatedContractText), {
							...withoutThread(attemptOptions),
							signal,
							credentials: accountState.credentials,
							callbacks: turnCallbacks
						});
						break;
					}
				} catch (error) {
					statsTracker.recordFailure({
						model: sent.id,
						durationMs: Math.max(0, Date.now() - chatStartedAt)
					});
					abortUpstream(error instanceof Error ? error : void 0);
					if (error instanceof DoubaoUpstreamError && sessionKey !== void 0) bumpFailure(sessionKey);
					if (isContinuationTurn && isInvalidParamFailure(error)) sessions.forget(sessionKey);
					throw overflowIfOversized(error, prompt);
				}
				const completedAt = Date.now();
				remember(result.conversationId);
				const emulated = emulate ? (() => {
					const parsedCalls = parseToolCalls(result.text, parsed.tools ?? []);
					return {
						calls: [...parsedCalls.calls, ...result.toolCalls ?? []],
						text: parsedCalls.text
					};
				})() : {
					calls: [],
					text: result.text
				};
				const content = [emulated.text, await imageMarkdownLocal(result.images, { signal })].filter((part) => part !== "").join("\n\n");
				signal.throwIfAborted();
				const usage = resolveChatUsage({
					messages: parsed.messages ?? [],
					...parsed.tools !== void 0 ? { tools: parsed.tools } : {},
					...emulatedContractText !== "" ? { emulatedContractText } : {},
					cachedPrefixMessages,
					answerText: content,
					...result.reasoningText !== void 0 ? { reasoningText: result.reasoningText } : {},
					...emulated.calls.length > 0 ? { toolCalls: emulated.calls } : {}
				});
				clearAccountCooldown(accountState.accountId);
				statsTracker.recordSuccess({
					model: sent.id,
					...sessionKey !== void 0 ? { sessionKey } : {},
					stream: false,
					continuation: isContinuationTurn,
					usage,
					ttftMs: null,
					durationMs: Math.max(0, completedAt - chatStartedAt),
					decodeMs: 0,
					...result.telemetry?.contextWindowUsage !== void 0 ? { upstreamContextWindow: result.telemetry.contextWindowUsage } : {},
					...result.telemetry?.firstPacketCostMs !== void 0 ? { upstreamFirstPacketMs: result.telemetry.firstPacketCostMs } : {},
					...result.telemetry?.ackCostMs !== void 0 ? { upstreamAckMs: result.telemetry.ackCostMs } : {},
					now: completedAt
				});
				writeJson(res, 200, {
					id: `doubao-${completedAt}`,
					object: "chat.completion",
					created: Math.floor(completedAt / 1e3),
					model: sent.id,
					requested_model: describeRequestedModel(parsed.model),
					choices: [{
						index: 0,
						message: {
							role: "assistant",
							content: content === "" ? " " : content,
							...result.reasoningText !== "" ? { reasoning_content: result.reasoningText } : {},
							...emulated.calls.length > 0 ? { tool_calls: emulated.calls.map((call) => ({
								id: call.id,
								type: "function",
								function: {
									name: call.name,
									arguments: call.arguments
								}
							})) } : {}
						},
						finish_reason: emulated.calls.length > 0 ? "tool_calls" : "stop"
					}],
					usage: usage.openai
				});
				return;
			}
			await streamCompletion(res, prompt, parsed, upstreamOptions, remember, () => sessions.forget(sessionKey), emulate, {
				signal,
				onActivity,
				clientGone,
				abortUpstream
			}, {
				modelId: sent.id,
				sessionKey,
				isContinuationTurn,
				cachedPrefixMessages,
				emulatedContractText,
				credentials,
				accountId: picked.id,
				accountCandidates: accountSwitching ? roster : [picked]
			});
		} catch (error) {
			writeFailure(res, error);
		}
	}
	/** Synchronous view of the origin; undefined until the socket is bound. */
	const baseUrlSync = () => {
		const address = server.address();
		if (address === null || typeof address === "string") return void 0;
		return `http://127.0.0.1:${address.port}`;
	};
	let closing;
	const close = () => closing ??= (async () => {
		sessions.flush();
		await ready.catch(() => {});
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, 2e3);
			timer.unref?.();
			server.close(() => {
				clearTimeout(timer);
				resolve();
			});
			server.closeAllConnections();
		});
	})();
	return {
		baseUrl,
		baseUrlSync,
		token: () => SHARED_SECRET,
		imagesEnabled: () => {
			const token = options.imagegenToken?.();
			return token !== void 0 && token !== "";
		},
		stats: () => statsTracker.snapshot(sessions.size),
		resetStats: () => {
			statsTracker.reset();
		},
		close
	};
}
//#endregion
//#region src/doubao-checkin-browser.ts
/**
* Daily check-in through the OFFICIAL activity page in a disposable browser.
*
* WHY THIS EXISTS. The claim endpoint cannot be called on its own. The page's
* own flow is a PAIR of requests — `landing/report` records the click on a
* specific card, and only then does `landing/checkin` grant. A bare claim is
* refused with `710010702 系统错误` no matter which body is sent. Worse, the
* official page also refuses a claim whose click was synthesised by
* `HTMLElement.click()`: the request chain sees an untrusted event even when
* every signature is valid.
*
* So this module does what the user would do: open the official activity page
* in a throwaway headless Chrome/Edge with the saved session, let the page's own
* SDK build the request, click the real button with CDP mouse events, and allow
* exactly ONE claim request through. Nothing is replayed, no signature is
* generated here, and the temporary profile is deleted afterwards.
*
* ADAPTED FROM `Jensen0925/dsh-doubao-dock` (MIT), whose maintainers verified
* this flow against live accounts on 2026-12-02 (200 points granted, balance
* re-read). Attribution: THIRD_PARTY_NOTICES.md.
*
* @module dsh-connect-doubao-diy/checkin-browser
*/
const CHECKIN_ORIGIN$1 = "https://www.doubao.com";
/** The activity surface; the check-in card lives on this page. */
const CHECKIN_PAGE_URL = `${CHECKIN_ORIGIN$1}/pc/agent-explore?enter_method=fixed_entry`;
/** Claim. Only forwarded when the page itself produced it. */
const CHECKIN_CLAIM_PATH = "/alice/ug/campaign/landing/checkin";
/** Account identity endpoint. Read-only; proves which account the page sees. */
const ACCOUNT_URL = `${CHECKIN_ORIGIN$1}/passport/account/info/v2/?aid=497858&device_platform=web`;
/** The official client's compatibility marker on activity requests. */
const COMPATIBILITY_MARKER = "SamanthaDoubao/2.38.18";
/** A check-in run must never outlive this; the browser is disposable. */
const DEFAULT_TIMEOUT_MS = 9e4;
var CheckinBrowserError = class extends Error {
	code;
	status;
	constructor(message, code, status = 502) {
		super(message);
		this.code = code;
		this.status = status;
		this.name = "CheckinBrowserError";
	}
};
function fail(code, message, status = 502) {
	return new CheckinBrowserError(message, code, status);
}
function unconfirmed() {
	return fail("CHECKIN_UNCONFIRMED", "尚未确认签到及奖励结果。请在豆包官方页面检查，勿重复提交。");
}
function pageChanged() {
	return fail("CHECKIN_PAGE_CHANGED", "豆包活动页重新打开后仍发生跳转，已停止签到。请在豆包官方页面核对今日状态后再试。", 409);
}
function record(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function stringOf(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
/** Numbers may arrive raw or formatted ("1,200"). */
function numberOf$1(value) {
	if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : void 0;
	if (typeof value === "string" && /^\d[\d,]*$/.test(value)) {
		const parsed = Number(value.replaceAll(",", ""));
		return Number.isFinite(parsed) ? parsed : void 0;
	}
}
/** Account ids are opaque; never coerce a float or a nested object. */
function parseUserId(value) {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
	if (typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value)) return value;
}
function parseCookieHeader(raw) {
	const source = raw.trim().replace(/^cookie\s*:\s*/i, "");
	if (source === "" || source.length > 32768 || /[\r\n\u0000-\u001f]/.test(source)) throw fail("INVALID_COOKIE", "保存的登录态格式无效，请重新扫码登录。", 400);
	const pairs = [];
	for (const part of source.split(";")) {
		if (part.trim() === "") continue;
		const at = part.indexOf("=");
		const name = at < 0 ? "" : part.slice(0, at).trim();
		const value = at < 0 ? "" : part.slice(at + 1).trim();
		if (name === "" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue;
		pairs.push({
			name,
			value
		});
	}
	if (pairs.length === 0) throw fail("INVALID_COOKIE", "保存的登录态里没有可用的 Cookie，请重新扫码登录。", 400);
	return pairs;
}
function assertBusiness(payload, httpStatus, phase) {
	const code = numberOf$1(payload.code ?? payload.error_code);
	if (httpStatus === 401 || httpStatus === 403 || code === 710012001) throw fail("SESSION_EXPIRED", "豆包未接受当前登录会话，请重新登录。", 401);
	if (code === 710022004) throw fail("RISK_CONTROL", "豆包要求人机验证，请在官方页面完成验证后再试。", 429);
	if (httpStatus === 429) throw fail("RATE_LIMITED", "豆包暂时限制了请求，请稍后再试。", 429);
	if (httpStatus !== 200 || ![0, 200].includes(code ?? -1)) {
		const labels = {
			identity: "核验签到账号",
			activity: "读取签到活动",
			claim: "提交签到",
			verification: "确认签到结果"
		};
		const details = [];
		if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) details.push(`HTTP ${String(httpStatus)}`);
		if (code !== void 0 && Number.isSafeInteger(code)) details.push(`上游错误码 ${String(code)}`);
		if (code === void 0) details.push("缺少有效业务状态码");
		const advice = phase === "claim" || phase === "verification" ? "请先在豆包官方页面核对签到和奖励结果，再决定是否重试。" : "尚未提交领取请求，请在豆包官方页面检查登录和活动状态。";
		throw fail("CHECKIN_UPSTREAM_ERROR", `${labels[phase]}失败${details.length > 0 ? `（${details.join("，")}）` : ""}。${advice}`);
	}
}
/**
* Read the daily task out of a campaign panel response.
*
* A missing task is meaningful only in a well-formed reply for this campaign;
* a malformed reply must not be mistaken for "this account has no activity" —
* that is the one answer that hides the feature without any error.
*/
function parseCampaign(payload) {
	const data = record(record(payload)?.data);
	if (!data || !Array.isArray(data.tasks) || data.tasks.some((task) => record(task) === void 0)) throw fail("CHECKIN_UPSTREAM_ERROR", "豆包签到活动响应缺少有效任务列表，请在官方页面确认状态。");
	const group = stringOf(data.campaign_group_code) ?? stringOf(data.campaign_code);
	if (group !== void 0 && group !== "pc_incentive_task_mvp_v3") throw fail("CHECKIN_UPSTREAM_ERROR", "豆包签到活动响应未确认当前活动，请在官方页面确认状态。");
	const task = data.tasks.map(record).find((row) => row?.task_kind === "daily_signin" || row?.task_kind === "daily_checkin" || row?.campaign_code === "daily_signin");
	if (task === void 0) return void 0;
	const daily = record(task.daily_checkin) ?? record(task.daily_signin);
	if (daily === void 0 || typeof daily.checked_in_today !== "boolean") throw fail("CHECKIN_UPSTREAM_ERROR", "豆包签到任务状态尚未确认，请在官方页面确认状态。");
	const reward = numberOf$1(record(daily.reward)?.reward_amount);
	return {
		checkedInToday: daily.checked_in_today,
		...reward !== void 0 ? { reward } : {},
		rewardFailed: numberOf$1(daily.reward_status) === 4
	};
}
/** Only the upstream's explicit acknowledgement proves a successful claim. */
function parseClaim(payload) {
	const data = record(record(payload)?.data);
	if (!data || data.checked_in !== true) throw unconfirmed();
	if (numberOf$1(data.reward_status) === 4) throw fail("CHECKIN_REWARD_FAILED", "豆包已记录签到，但签到奖励发放失败，请在官方页面查看。");
	if (typeof data.idempotent !== "boolean") throw unconfirmed();
	const reward = numberOf$1(data.reward_amount);
	return {
		status: data.idempotent === true ? "already" : "claimed",
		...reward !== void 0 ? { reward } : {}
	};
}
var CdpConnection = class CdpConnection {
	socket;
	onEvent;
	nextId = 0;
	pending = /* @__PURE__ */ new Map();
	constructor(socket) {
		this.socket = socket;
		socket.addEventListener("message", (event) => {
			const data = typeof event.data === "string" ? event.data : "";
			if (data === "") return;
			let frame;
			try {
				frame = JSON.parse(data);
			} catch {
				return;
			}
			if (frame.id !== void 0) {
				const request = this.pending.get(frame.id);
				if (request === void 0) return;
				this.pending.delete(frame.id);
				clearTimeout(request.timer);
				if (frame.error !== void 0) {
					request.reject(fail("BROWSER_PROTOCOL", "无法读取独立签到浏览器的状态。"));
					return;
				}
				request.resolve(frame.result ?? {});
				return;
			}
			try {
				this.onEvent?.(frame);
			} catch {}
		});
		socket.addEventListener("close", () => {
			for (const request of this.pending.values()) {
				clearTimeout(request.timer);
				request.reject(fail("BROWSER_CLOSED", "后台签到浏览器已退出，未能确认签到结果。", 409));
			}
			this.pending.clear();
		});
		socket.addEventListener("error", () => {
			for (const request of this.pending.values()) {
				clearTimeout(request.timer);
				request.reject(fail("BROWSER_PROTOCOL", "独立签到浏览器连接异常。"));
			}
			this.pending.clear();
		});
	}
	static async connect(url, signal) {
		const Ctor = globalThis.WebSocket;
		if (Ctor === void 0) throw fail("BROWSER_PROTOCOL", "当前 Node 版本不支持 WebSocket，无法启动签到浏览器。");
		const socket = new Ctor(url);
		await new Promise((resolve, reject) => {
			const opened = () => {
				cleanup();
				resolve();
			};
			const failed = () => {
				cleanup();
				reject(fail("BROWSER_PROTOCOL", "无法连接独立签到浏览器。"));
			};
			const aborted = () => {
				cleanup();
				reject(fail("ABORTED", "签到已取消。", 499));
			};
			const cleanup = () => {
				socket.removeEventListener("open", opened);
				socket.removeEventListener("error", failed);
				signal.removeEventListener("abort", aborted);
			};
			socket.addEventListener("open", opened);
			socket.addEventListener("error", failed);
			signal.addEventListener("abort", aborted, { once: true });
			if (signal.aborted) aborted();
		});
		return new CdpConnection(socket);
	}
	call(method, params = {}, sessionId) {
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(fail("BROWSER_TIMEOUT", "独立签到浏览器响应超时，已停止签到。"));
			}, 2e4);
			timer.unref?.();
			this.pending.set(id, {
				resolve,
				reject,
				timer
			});
			this.socket.send(JSON.stringify({
				id,
				method,
				params,
				...sessionId !== void 0 ? { sessionId } : {}
			}));
		});
	}
	isSocketClosed() {
		return this.socket.readyState === 3;
	}
	close() {
		try {
			this.socket.close();
		} catch {}
	}
};
/**
* Starts only an owned, headless Chrome/Edge process, with its own loopback CDP
* port and a throwaway profile. It never attaches to the user's browser.
*/
async function launchCheckinBrowser(options) {
	options.signal.throwIfAborted();
	const executable = findBrowser();
	if (executable === void 0) throw fail("BROWSER_NOT_FOUND", "未找到 Chrome 或 Edge，请安装浏览器后再签到。", 400);
	mkdirSync(options.directory, {
		recursive: true,
		mode: 448
	});
	const profile = mkdtempSync(join(options.directory, "checkin-browser-"));
	let child;
	let cdp;
	let exited = false;
	let closing;
	const close = () => {
		closing ??= (async () => {
			if (cdp !== void 0) {
				cdp.call("Browser.close").catch(() => {});
				cdp.close();
			}
			if (child !== void 0) await terminateBrowser(child);
			for (let attempt = 0; attempt < 5; attempt++) try {
				rmSync(profile, {
					recursive: true,
					force: true
				});
				return;
			} catch {
				await setTimeout$1(100);
			}
			throw fail("BROWSER_CLEANUP_FAILED", "后台签到浏览器已退出，但临时目录清理失败，请检查本机目录权限。");
		})();
		return closing;
	};
	try {
		chmodSync(profile, 448);
		child = spawn(executable, [
			"--headless=new",
			"--window-size=1280,900",
			"--remote-debugging-address=127.0.0.1",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-sync",
			"about:blank"
		], {
			stdio: "ignore",
			windowsHide: true,
			detached: false,
			shell: false
		});
		child.once("exit", () => {
			exited = true;
		});
		child.once("error", () => {
			exited = true;
		});
		let wsUrl;
		const deadline = Date.now() + 2e4;
		while (!exited && Date.now() < deadline) {
			options.signal.throwIfAborted();
			try {
				const [port, path] = readFileSync(join(profile, "DevToolsActivePort"), "utf8").trim().split(/\r?\n/);
				if (/^\d+$/.test(port ?? "") && Number(port) > 0 && Number(port) < 65536 && /^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(path ?? "")) {
					wsUrl = `ws://127.0.0.1:${String(Number(port))}${path}`;
					break;
				}
			} catch {}
			await setTimeout$1(100, void 0, { signal: options.signal });
		}
		if (wsUrl === void 0) throw fail("BROWSER_START_FAILED", "独立签到浏览器未能启动，请检查浏览器后重试。");
		cdp = await CdpConnection.connect(wsUrl, options.signal);
		const targets = await cdp.call("Target.getTargets");
		const target = Array.isArray(targets.targetInfos) ? targets.targetInfos.map(record).find((row) => row?.type === "page" && row.url === "about:blank" && typeof row.targetId === "string") : void 0;
		if (target === void 0 || typeof target.targetId !== "string") throw fail("BROWSER_START_FAILED", "无法定位本次后台签到页面。");
		const attached = await cdp.call("Target.attachToTarget", {
			targetId: target.targetId,
			flatten: true
		});
		if (typeof attached.sessionId !== "string") throw fail("BROWSER_PROTOCOL", "无法连接本次独立签到页面。");
		const connection = cdp;
		return {
			cdp: connection,
			sessionId: attached.sessionId,
			targetId: target.targetId,
			isClosed: () => exited || connection.isSocketClosed(),
			close
		};
	} catch (error) {
		await close().catch(() => {});
		throw error;
	}
}
async function claimCheckinWithBrowser(options) {
	return runCheckinBrowser(options, false);
}
async function runCheckinBrowser(options, readOnly) {
	const expectedUserId = options.expectedUserId === void 0 ? void 0 : parseUserId(options.expectedUserId);
	if (options.expectedUserId !== void 0 && expectedUserId === void 0) throw fail("IDENTITY_INCOMPLETE", "当前账号缺少稳定用户身份，请重新登录后再签到。", 400);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw fail("INVALID_CONFIG", "签到等待时间无效。", 400);
	if (options.signal?.aborted === true) throw fail("ABORTED", "签到已取消。", 499);
	const abortedByCaller = () => options.signal?.aborted === true;
	const cookie = parseCookieHeader(options.session.cookie);
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort();
	}, timeoutMs);
	timer.unref?.();
	const signal = options.signal === void 0 ? controller.signal : AbortSignal.any([options.signal, controller.signal]);
	let runtime;
	let finished = false;
	let forwarded = 0;
	let armed = false;
	let verified;
	let failure;
	let sequence = 0;
	let claimNetworkId;
	const requests = /* @__PURE__ */ new Map();
	try {
		runtime = await (options.launch ?? launchCheckinBrowser)({
			directory: options.directory,
			signal
		});
		const { cdp, sessionId, targetId } = runtime;
		const call = (method, params = {}, page = true) => {
			signal.throwIfAborted();
			return cdp.call(method, params, page ? sessionId : void 0);
		};
		const check = () => {
			signal.throwIfAborted();
			if (failure !== void 0) throw failure;
			if (runtime.isClosed()) throw fail("BROWSER_CLOSED", "后台签到浏览器已退出，未能确认签到结果。", 409);
		};
		const launchTask = (task) => {
			task.catch((error) => {
				if (finished) return;
				failure = error instanceof CheckinBrowserError ? error : fail("BROWSER_PROTOCOL", "无法确认独立签到浏览器的响应。");
			});
		};
		cdp.onEvent = (frame) => {
			if (finished || signal.aborted) return;
			sequence += 1;
			if (frame.method === "Target.targetDestroyed" && frame.params?.targetId === targetId || frame.method === "Target.detachedFromTarget" && frame.params?.sessionId === sessionId) {
				failure = fail("BROWSER_CLOSED", "后台签到浏览器已退出，未能确认签到结果。", 409);
				return;
			}
			if (frame.sessionId !== sessionId) return;
			const params = frame.params ?? {};
			const request = record(params.request);
			if (frame.method === "Fetch.requestPaused" && typeof params.requestId === "string") {
				let valid = false;
				try {
					const url = new URL(String(request?.url));
					valid = url.origin === "https://www.doubao.com" && url.pathname === "/alice/ug/campaign/landing/checkin" && request?.method === "POST" && record(JSON.parse(String(request.postData)))?.scene === "pc_incentive_task_mvp_v3";
				} catch {}
				if (!readOnly && valid && armed && forwarded === 0 && !signal.aborted) {
					armed = false;
					const networkId = typeof params.networkId === "string" ? params.networkId : void 0;
					if (networkId === void 0) {
						failure = unconfirmed();
						launchTask(call("Fetch.failRequest", {
							requestId: params.requestId,
							errorReason: "BlockedByClient"
						}).then(() => {}));
						return;
					}
					forwarded += 1;
					claimNetworkId = networkId;
					launchTask(call("Fetch.continueRequest", { requestId: params.requestId }).then(() => {}));
				} else {
					if (!readOnly && forwarded === 0) failure = unconfirmed();
					launchTask(call("Fetch.failRequest", {
						requestId: params.requestId,
						errorReason: "BlockedByClient"
					}).then(() => {}));
				}
				return;
			}
			if (frame.method === "Network.requestWillBeSent" && typeof params.requestId === "string" && request?.method === "POST") try {
				const url = new URL(String(request.url));
				const body = record(JSON.parse(String(request.postData)));
				if (url.origin !== "https://www.doubao.com") return;
				if (url.pathname === "/alice/ug/campaign/v3/detail/" && body?.campaign_group_code === "pc_incentive_task_mvp_v3") requests.set(params.requestId, {
					kind: "activity",
					order: sequence
				});
				if (url.pathname === "/alice/ug/campaign/landing/checkin" && body?.scene === "pc_incentive_task_mvp_v3") requests.set(params.requestId, {
					kind: "claim",
					order: sequence
				});
			} catch {}
			const entry = typeof params.requestId === "string" ? requests.get(params.requestId) : void 0;
			if (entry === void 0) return;
			if (frame.method === "Network.responseReceived") {
				entry.httpStatus = numberOf$1(record(params.response)?.status);
				entry.responseOrder = sequence;
			}
			if (frame.method === "Network.loadingFailed") {
				if (entry.kind === "claim" && params.requestId === claimNetworkId) failure = unconfirmed();
				return;
			}
			if (frame.method !== "Network.loadingFinished") return;
			if (entry.kind === "claim" && params.requestId !== claimNetworkId) return;
			launchTask((async () => {
				const response = await call("Network.getResponseBody", { requestId: params.requestId });
				if (finished) return;
				if (typeof response.body !== "string" || response.body.length > 2e6) throw unconfirmed();
				let payload;
				try {
					payload = record(JSON.parse(response.base64Encoded === true ? Buffer.from(response.body, "base64").toString("utf8") : response.body));
				} catch {
					throw unconfirmed();
				}
				if (payload === void 0) throw unconfirmed();
				assertBusiness(payload, entry.httpStatus ?? 0, entry.kind === "claim" ? "claim" : forwarded > 0 ? "verification" : "activity");
				entry.payload = payload;
				if (entry.kind === "activity") try {
					entry.task = parseCampaign(payload);
				} catch {
					throw unconfirmed();
				}
				entry.parsed = true;
			})());
		};
		await call("Page.enable");
		await call("Runtime.enable");
		await call("Network.enable", {
			maxTotalBufferSize: 1e7,
			maxResourceBufferSize: 2e6,
			enableDurableMessages: true
		});
		await call("Fetch.enable", { patterns: [{
			urlPattern: `${CHECKIN_ORIGIN$1}${CHECKIN_CLAIM_PATH}*`,
			requestStage: "Request"
		}] });
		const version = await call("Browser.getVersion", {}, false);
		if (typeof version.userAgent !== "string" || version.userAgent.trim() === "" || /[\r\n]/.test(version.userAgent)) throw fail("BROWSER_PROTOCOL", "无法读取独立浏览器身份。");
		await call("Network.setCookies", { cookies: cookie.map(({ name, value }) => ({
			name,
			value,
			domain: ".doubao.com",
			path: "/",
			secure: true,
			httpOnly: !/(?:csrf|xsrf)/i.test(name) && /^(?:session|sid(?:_|$)|uid(?:_|$)|passport)/i.test(name),
			sameSite: "Lax"
		})) });
		const evaluate = async (expression) => {
			const result = await call("Runtime.evaluate", {
				expression,
				returnByValue: true,
				awaitPromise: true,
				userGesture: true
			});
			if (result.exceptionDetails !== void 0) throw fail("BROWSER_PROTOCOL", "无法读取豆包官方页面，请在浏览器中检查。");
			return record(record(result.result)?.value) ?? {};
		};
		const waitForPage = async () => {
			const readyDeadline = Date.now() + 1e4;
			for (;;) {
				check();
				let wrongPage = false;
				try {
					const state = await evaluate(`({ready:document.readyState!=='loading',activityPage:location.origin===${JSON.stringify(CHECKIN_ORIGIN$1)}&&location.pathname==='/pc/agent-explore',wrongOrigin:location.href!=='about:blank'&&(location.origin!==${JSON.stringify(CHECKIN_ORIGIN$1)}||location.pathname!=='/pc/agent-explore')})`);
					if (state.ready === true && state.activityPage === true) return true;
					wrongPage = state.ready === true && state.wrongOrigin === true;
				} catch (error) {
					if (!(error instanceof CheckinBrowserError) || !["BROWSER_PROTOCOL", "BROWSER_TIMEOUT"].includes(error.code) || Date.now() >= readyDeadline) throw error;
				}
				if (Date.now() >= readyDeadline) {
					if (wrongPage) return false;
					throw fail("BROWSER_NAVIGATION_FAILED", "豆包活动页面未能打开，请检查网络后重试。");
				}
				await setTimeout$1(100, void 0, { signal });
			}
		};
		if ((await call("Page.navigate", { url: CHECKIN_PAGE_URL })).errorText !== void 0) throw fail("BROWSER_NAVIGATION_FAILED", "豆包活动页面未能打开，请检查网络后重试。");
		if (!await waitForPage()) throw fail("BROWSER_NAVIGATION_FAILED", "豆包活动页面发生跳转，请在豆包官方页面检查。");
		const uaMetadata = record(await evaluate(`(async()=>{const data=navigator.userAgentData;if(!data||typeof data.getHighEntropyValues!=='function')return null;const high=await data.getHighEntropyValues(['architecture','bitness','model','platformVersion','fullVersionList','wow64']);return{brands:data.brands,platform:data.platform,mobile:data.mobile,...high}})()`));
		const brands = Array.isArray(uaMetadata?.brands) ? uaMetadata.brands.map(record).filter((row) => row !== void 0 && typeof row.brand === "string" && typeof row.version === "string").map((row) => ({
			brand: row.brand,
			version: row.version
		})) : [];
		const fullVersionList = Array.isArray(uaMetadata?.fullVersionList) ? uaMetadata.fullVersionList.map(record).filter((row) => row !== void 0 && typeof row.brand === "string" && typeof row.version === "string").map((row) => ({
			brand: row.brand,
			version: row.version
		})) : [];
		if (uaMetadata === void 0 || brands.length === 0 || fullVersionList.length === 0 || typeof uaMetadata.platform !== "string" || uaMetadata.platform === "" || typeof uaMetadata.platformVersion !== "string" || typeof uaMetadata.architecture !== "string" || typeof uaMetadata.model !== "string" || typeof uaMetadata.mobile !== "boolean" || typeof uaMetadata.bitness !== "string" || typeof uaMetadata.wow64 !== "boolean") throw fail("BROWSER_PROTOCOL", "无法读取独立浏览器的客户端提示信息，已停止签到。");
		const savedUa = options.session.userAgent?.replace(/[\r\n]/g, "").trim();
		await call("Emulation.setUserAgentOverride", {
			userAgent: savedUa !== void 0 && savedUa !== "" ? `${savedUa.replace(/\s*Samantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/g, "").replace(/\bHeadlessChrome\//g, "Chrome/")} ${COMPATIBILITY_MARKER}` : `${version.userAgent.replace(/\s*Samantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/g, "").replace(/\bHeadlessChrome\//g, "Chrome/")} ${COMPATIBILITY_MARKER}`,
			acceptLanguage: "zh-CN,zh;q=0.9",
			userAgentMetadata: {
				brands,
				fullVersionList,
				platform: uaMetadata.platform,
				platformVersion: uaMetadata.platformVersion,
				architecture: uaMetadata.architecture,
				model: uaMetadata.model,
				mobile: uaMetadata.mobile,
				bitness: uaMetadata.bitness,
				wow64: uaMetadata.wow64
			}
		});
		for (const [id, entry] of requests) if (entry.kind === "activity") requests.delete(id);
		if ((await call("Page.navigate", { url: CHECKIN_PAGE_URL })).errorText !== void 0) throw fail("BROWSER_NAVIGATION_FAILED", "豆包活动页面未能打开，请检查网络后重试。");
		if (!await waitForPage()) throw fail("BROWSER_NAVIGATION_FAILED", "豆包活动页面发生跳转，请在豆包官方页面检查。");
		const identity = async () => {
			check();
			const result = await evaluate(`(async()=>{
        if(location.origin!==${JSON.stringify(CHECKIN_ORIGIN$1)}||location.pathname!=='/pc/agent-explore')return {wrongOrigin:true};
        const r=await fetch(${JSON.stringify(ACCOUNT_URL)},{credentials:'include',redirect:'error'});
        const readText=async()=>{
          if(!r.body)return '';
          const reader=r.body.getReader(),decoder=new TextDecoder(),parts=[];
          let size=0,complete=false;
          try{
            for(;;){
              const {done,value}=await reader.read();
              if(done){complete=true;break}
              size+=value.byteLength;
              if(size>1048576)return;
              parts.push(decoder.decode(value,{stream:true}));
            }
            parts.push(decoder.decode());
            return parts.join('');
          }finally{
            if(!complete)void reader.cancel().catch(()=>{});
            reader.releaseLock();
          }
        };
        let p;try{p=JSON.parse(await readText())}catch{return {httpStatus:r.status}}
        if(!p||typeof p!=='object'||Array.isArray(p))return {httpStatus:r.status};
        const d=p.data;
        return {httpStatus:r.status,code:p.code??p.error_code??0,accountCode:d?.error_code??0,userId:d?.user_id_str??d?.user_id??d?.uid};
      })()`);
			if (result.wrongOrigin === true) return false;
			assertBusiness(result, numberOf$1(result.httpStatus) ?? 0, forwarded > 0 ? "verification" : "identity");
			if (numberOf$1(result.accountCode) !== 0) throw fail("SESSION_EXPIRED", "豆包未接受当前登录会话，请重新登录。", 401);
			if (expectedUserId !== void 0) {
				const actual = parseUserId(result.userId);
				if (actual === void 0) throw fail("IDENTITY_UNCONFIRMED", "无法确认当前浏览器的稳定用户身份，已停止签到。", 409);
				if (actual !== expectedUserId) throw fail("ACCOUNT_CHANGED", "后台签到浏览器中的账号与所选账号不一致，已停止签到。", 409);
			} else if (parseUserId(result.userId) === void 0) throw fail("IDENTITY_UNCONFIRMED", "无法确认当前浏览器的登录身份，已停止签到。", 409);
			return true;
		};
		if (!await identity()) throw pageChanged();
		let initial;
		for (;;) {
			check();
			initial = [...requests.values()].filter((entry) => entry.kind === "activity" && entry.parsed).at(-1);
			if (initial !== void 0) break;
			await setTimeout$1(100, void 0, { signal });
		}
		if (readOnly) {
			if (initial.task?.rewardFailed === true) throw fail("CHECKIN_REWARD_FAILED", "豆包签到奖励发放失败，请在官方页面查看。");
			const observation = initial.task === void 0 ? { status: "unavailable" } : initial.task.checkedInToday ? {
				status: "already",
				...initial.task.reward !== void 0 ? { reward: initial.task.reward } : {}
			} : { status: "pending" };
			verified = observation;
			return observation;
		}
		if (initial.task === void 0) {
			verified = { status: "unavailable" };
			return verified;
		}
		if (initial.task.rewardFailed) throw fail("CHECKIN_REWARD_FAILED", "豆包签到奖励发放失败，请在官方页面查看。");
		if (initial.task.checkedInToday) {
			verified = {
				status: "already",
				...initial.task.reward !== void 0 ? { reward: initial.task.reward } : {}
			};
			return verified;
		}
		const buttonExpression = (point) => `(()=>{if(location.origin!==${JSON.stringify(CHECKIN_ORIGIN$1)}||location.pathname!=='/pc/agent-explore')return {wrongOrigin:true};const b=[...document.querySelectorAll('button,[role="button"]')].filter(e=>e.textContent?.replace(/\\s/g,'')==='立即签到'&&!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none');if(b.length!==1)return {count:b.length};${point ? "b[0].scrollIntoView({block:'center',inline:'center',behavior:'instant'});const r=b[0].getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(x<0||y<0||x>=innerWidth||y>=innerHeight||!b[0].contains(document.elementFromPoint(x,y)))return {blocked:true};return {count:1,x,y}" : "return {count:1}"}})()`;
		let pageRecoveryUsed = false;
		const recoverActivityPage = async () => {
			if (pageRecoveryUsed) throw pageChanged();
			pageRecoveryUsed = true;
			const previousOrder = sequence;
			if ((await call("Page.navigate", { url: CHECKIN_PAGE_URL })).errorText !== void 0) throw fail("BROWSER_NAVIGATION_FAILED", "豆包活动页面未能重新打开，请检查网络后重试。");
			if (!await waitForPage()) throw pageChanged();
			if (!await identity()) throw pageChanged();
			for (;;) {
				check();
				const refreshed = [...requests.values()].filter((entry) => entry.kind === "activity" && entry.order > previousOrder && entry.parsed).at(-1);
				if (refreshed !== void 0) {
					initial = refreshed;
					if (initial.task === void 0) return { status: "unavailable" };
					if (initial.task.rewardFailed) throw fail("CHECKIN_REWARD_FAILED", "豆包签到奖励发放失败，请在官方页面查看。");
					if (initial.task.checkedInToday) return {
						status: "already",
						...initial.task.reward !== void 0 ? { reward: initial.task.reward } : {}
					};
					return;
				}
				await setTimeout$1(100, void 0, { signal });
			}
		};
		let clickPosition;
		for (;;) {
			check();
			const candidate = await evaluate(buttonExpression(false));
			if (candidate.wrongOrigin === true) {
				const recovered = await recoverActivityPage();
				if (recovered !== void 0) {
					verified = recovered;
					return recovered;
				}
				continue;
			}
			if (typeof candidate.count === "number" && candidate.count > 1) throw fail("CHECKIN_BUTTON_UNCONFIRMED", `检测到 ${String(candidate.count)} 个可用的「立即签到」按钮，无法唯一确认，已停止签到。`, 409);
			if (candidate.count !== 1) {
				await setTimeout$1(100, void 0, { signal });
				continue;
			}
			if (!await identity()) {
				const recovered = await recoverActivityPage();
				if (recovered !== void 0) {
					verified = recovered;
					return recovered;
				}
				continue;
			}
			const point = await evaluate(buttonExpression(true));
			if (point.wrongOrigin === true) {
				const recovered = await recoverActivityPage();
				if (recovered !== void 0) {
					verified = recovered;
					return recovered;
				}
				continue;
			}
			if (point.blocked === true || point.count !== 1 || typeof point.x !== "number" || typeof point.y !== "number" || !Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0) throw fail("CHECKIN_BUTTON_UNCONFIRMED", "无法确认官方签到按钮的可点击位置，已停止签到。", 409);
			clickPosition = {
				x: point.x,
				y: point.y
			};
			break;
		}
		const { x, y } = clickPosition;
		check();
		armed = true;
		await call("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x,
			y
		});
		check();
		await call("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x,
			y,
			button: "left",
			buttons: 1,
			clickCount: 1
		});
		check();
		await call("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x,
			y,
			button: "left",
			buttons: 0,
			clickCount: 1
		});
		for (;;) {
			check();
			const claim = claimNetworkId === void 0 ? void 0 : requests.get(claimNetworkId);
			if (claim?.parsed === true && claim.payload !== void 0) {
				const result = parseClaim(claim.payload);
				if (numberOf$1(record(claim.payload.data)?.reward_status) !== 3) throw unconfirmed();
				const confirmed = [...requests.values()].filter((entry) => entry.kind === "activity" && entry.parsed === true && entry.order > (claim.responseOrder ?? Number.MAX_SAFE_INTEGER)).at(-1);
				if (confirmed !== void 0) {
					if (confirmed.task?.checkedInToday !== true || confirmed.task.rewardFailed) throw unconfirmed();
					if (!await identity()) throw unconfirmed();
					verified = result;
					return result;
				}
			}
			await setTimeout$1(100, void 0, { signal });
		}
	} catch (error) {
		if (abortedByCaller()) {
			if (forwarded > 0 && verified === void 0) throw unconfirmed();
			throw fail("ABORTED", "签到已取消；若已点击签到，请先在豆包官方页面确认结果。", 499);
		}
		if (controller.signal.aborted) {
			if (forwarded > 0 && verified === void 0) throw unconfirmed();
			throw fail("TIMEOUT", "等待豆包签到页面超时，请检查网络后再试。", 504);
		}
		if (error instanceof CheckinBrowserError) throw error;
		throw fail("BROWSER_PROTOCOL", "独立浏览器签到未完成，请在豆包官方页面检查。");
	} finally {
		finished = true;
		armed = false;
		clearTimeout(timer);
		if (runtime !== void 0) {
			runtime.cdp.onEvent = void 0;
			try {
				await runtime.close();
			} catch {
				if (verified === void 0) throw fail("BROWSER_CLEANUP_FAILED", "后台签到浏览器已退出，但临时目录清理失败；请在官方页面核对签到状态。");
			}
		}
	}
}
//#endregion
//#region src/doubao-checkin.ts
/**
* Doubao daily check-in (每日签到, +200 quota) and its once-a-day scheduler.
*
* Two upstream calls, both POST, both plain cookie auth:
*
*   POST /alice/ug/campaign/v3/detail/       read the task panel
*   POST /alice/ug/campaign/landing/checkin  claim; idempotent server-side
*
* Verified 2026-11-17 against a live account with this plugin's own sealed
* session: the panel answered code 0 with checked_in_today true, streak 27,
* reward 200; a REPLAYED claim answered idempotent true and reward_amount 200
* without granting a second time. That idempotency is what makes running the
* claim on a scheduler safe -- the worst case for a redundant attempt is a
* no-op, never a double grant.
*
* THE PARAM SET IS NOT THE CHAT ONE. These endpoints belong to the PC web
* activity surface: aid 497858 (the chat surface uses 582478) plus the
* doubao_pc_version pair. Sent the chat parameter set they answer HTTP 200
* with code 1 and an EMPTY body -- a success-shaped failure that reads as
* "no activity" rather than as a bug. Only the query differs; the headers are
* shared, and buildHeaders() goes through verbatim.
*
* NOTHING HERE THROWS. Check-in is a bonus, never the product: an endpoint that
* moves or renames a field must degrade to one quiet line in the card while
* chat, image generation and the quota panel keep working.
*
* @module dsh-connect-doubao-diy/checkin
*/
const CHECKIN_ORIGIN = "https://www.doubao.com";
/** Panel read: today's state, the streak and the lifetime total. */
const CHECKIN_DETAIL_ENDPOINT = `${CHECKIN_ORIGIN}/alice/ug/campaign/v3/detail/`;
/** Campaign group this client is enrolled in; the claim carries it as scene. */
const CHECKIN_CAMPAIGN_GROUP = "pc_incentive_task_mvp_v3";
/** Where the last refusal cooldown is remembered across host restarts. */
const CHECKIN_STATE_FILENAME = "dsh-connect-doubao.checkin.json";
/** Where disposable check-in browsers keep their profiles. */
function checkinBrowserDir() {
	return join(homeDir(), ".dsh", "checkin-browser");
}
/** How long one browser-driven claim may take before it is abandoned. */
const CHECKIN_BROWSER_TIMEOUT_MS = 9e4;
/** Ceiling on one check-in call, in ms. It is a bonus; it never owns the turn. */
const CHECKIN_REQUEST_TIMEOUT_MS = 15e3;
/**
* Non-secret PC-web activity identity.
*
* NOT the chat surface's `CLIENT_PARAMS`: `aid` must be 497858 there is no
* `client_platform`, and `doubao_device_platform` is `web` rather than
* `desktop`. Verified on 2026-11-17 -- the chat set answers `code: 1` with an
* empty body on the same cookie, this set answers the panel.
*
* The empty `device_id` / `region` / `sys_region` are part of the shape, not an
* omission: filling them in with the desktop ids made the panel answer `code: 2`.
*/
const CAMPAIGN_PARAMS = {
	version_code: "20800",
	language: "zh",
	device_platform: "web",
	doubao_device_platform: "web",
	aid: "497858",
	real_aid: "497858",
	pkg_type: "release_version",
	pc_version: "2.32.6",
	doubao_pc_version: "5.72.66",
	samantha_web: "1",
	web_platform: "desktop",
	"use-olympus-account": "1",
	web_tab_id: "0",
	web_id: "7677868049198630415",
	tea_uuid: "2697515174213273",
	device_id: "",
	region: "",
	sys_region: ""
};
/** "This cookie is dead" -- distinct from "this account has no such task". */
const CODE_LOGIN_INVALID = 710012001;
/**
* The server's generic "system error" business code.
*
* NOT "this account has no check-in activity". Measured 2026-12-04: a claim
* answered `{code:710010702, msg:'系统错误', message:'system error'}` while the
* panel for the SAME session read checked_in_today false, streak 9 and a 200
* grant -- the activity plainly existed. The same code is the documented
* generic failure elsewhere in this plugin (see doubao-upstream's task-runtime
* notes), so it must degrade to `failed` and stay retryable.
*
* Reporting it as "no activity" told the user their account does not have the
* feature, which is the one wrong answer retrying cannot recover from.
*/
const CODE_SYSTEM_ERROR = 710010702;
/**
* Beijing is the account's day boundary, so it is the scheduler's too.
*
* Computed from the UTC epoch by shifting it and reading the UTC date back: that
* is correct for every instant, with no DST table and no `Intl` locale
* dependency (a host is free to run with a trimmed ICU).
*/
const BEIJING_OFFSET_MS = 288e5;
function beijingDayKey(now = Date.now()) {
	return new Date(now + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}
function campaignQueryUrl(endpoint) {
	return `${endpoint}?${new URLSearchParams(CAMPAIGN_PARAMS).toString()}`;
}
/**
* Read a field that arrives as a number OR a formatted string.
*
* The panel formats some amounts for display ("10,550") and sends others raw. A
* parse that only handled one shape would report the streak -- or the grant --
* as null while the data was right there.
*/
function numberOf(value) {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string") {
		const parsed = Number(value.replace(/[^0-9.-]/g, ""));
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}
function textOf(value) {
	return typeof value === "string" && value !== "" ? value : null;
}
/**
* POST one campaign call.
*
* Never throws: every failure mode is a value the card can render, because the
* alternative -- an exception -- trips the card's error boundary and blanks the
* whole slot over a bonus nobody asked for.
*/
/**
* Minimum gap between two campaign calls, in ms.
*
* These endpoints are a BONUS surface with no retry budget of their own: a burst
* of probes (a debugger, a card that re-renders, a scheduler tick landing next
* to a manual press) reaches the same account-level risk control that gates
* chat, and once that fires the manual button fails too. Measured 2026-12-04:
* six variant probes inside a minute were enough to get the claim endpoint
* answering 710010702 for everything, including the user's own click.
*/
const CAMPAIGN_MIN_GAP_MS = 3e3;
/** How long to stop calling the campaign surface after a refusal, in ms. */
const CAMPAIGN_COOLDOWN_MS = 9e5;
let lastCampaignAt = 0;
let campaignBlockedUntil = 0;
/**
* Where the refusal cooldown is remembered across host restarts.
*
* Overridable so a test run never reads or writes the real file: a leaked
* cooldown would silence the next run, and a test would silence the card.
*/
function checkinStateFilePath() {
	const override = process.env.DSH_DOUBAO_CHECKIN_STATE;
	if (typeof override === "string" && override !== "") return override;
	return join(homeDir(), ".dsh", CHECKIN_STATE_FILENAME);
}
/** Epoch ms until which the campaign surface must not be touched, 0 for none. */
function readCheckinCooldown() {
	try {
		const until = JSON.parse(readFileSync(checkinStateFilePath(), "utf-8")).blockedUntil;
		return typeof until === "number" && Number.isFinite(until) && until > 0 ? until : 0;
	} catch {
		return 0;
	}
}
/** Remember a refusal cooldown so a restart does not walk back into it. */
function writeCheckinCooldown(until, reason) {
	const path = checkinStateFilePath();
	const temp = `${path}.${String(process.pid)}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(temp, `${JSON.stringify({
			blockedUntil: until,
			reason,
			at: Date.now()
		}, null, 2)}\n`, "utf-8");
		renameSync(temp, path);
	} catch {
		try {
			unlinkSync(temp);
		} catch {}
	}
}
/** Drop the persisted cooldown. Called once a claim actually succeeds. */
function clearCheckinCooldown() {
	try {
		unlinkSync(checkinStateFilePath());
	} catch {}
}
/**
* Arm the cooldown in memory AND on disk.
*
* The in-memory timer alone died with the process, so a restart -- or the card's
* own button, which does not go through the scheduler -- re-asked the same closed
* door immediately, which is the stampede the cooldown exists to prevent.
*/
function armCampaignCooldown(reason) {
	campaignBlockedUntil = Date.now() + CAMPAIGN_COOLDOWN_MS;
	writeCheckinCooldown(campaignBlockedUntil, reason);
}
/**
* True when a refusal happened recently enough that we must not call again.
*
* The file is consulted whenever memory says "not blocked", so the record
* survives a restart. One small read per campaign call is free: those calls are
* already spaced by {@link CAMPAIGN_MIN_GAP_MS}.
*/
function campaignCoolingDown() {
	if (Date.now() < campaignBlockedUntil) return true;
	const remembered = readCheckinCooldown();
	if (remembered > Date.now()) {
		campaignBlockedUntil = remembered;
		return true;
	}
	return false;
}
async function postCampaign(endpoint, body, resolvedCredentials) {
	if (campaignCoolingDown()) {
		const minutes = Math.max(1, Math.ceil((campaignBlockedUntil - Date.now()) / 6e4));
		return {
			kind: "failed",
			error: `签到接口冷却中，约 ${String(minutes)} 分钟后再试。本次没有发出请求。`
		};
	}
	const credentials = resolvedCredentials ?? loadDoubaoCredentials();
	if (!credentials.ok) return {
		kind: "needs_login",
		error: credentials.reason ?? "还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。"
	};
	const wait = Math.max(0, lastCampaignAt + CAMPAIGN_MIN_GAP_MS - Date.now());
	if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
	lastCampaignAt = Date.now();
	let response;
	try {
		response = await fetch(campaignQueryUrl(endpoint), {
			method: "POST",
			headers: buildHeaders(credentials, { "content-type": "application/json" }),
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(CHECKIN_REQUEST_TIMEOUT_MS)
		});
	} catch (error) {
		const name = error.name;
		return {
			kind: "failed",
			error: (name === "TimeoutError" || name === "AbortError" ? `豆包签到接口 ${String(Math.round(CHECKIN_REQUEST_TIMEOUT_MS / 1e3))} 秒未响应` : String(error?.message ?? "network error")).slice(0, 160)
		};
	}
	if (response.status === 401 || response.status === 403) return {
		kind: "needs_login",
		error: `豆包拒绝了这次签到请求（HTTP ${String(response.status)}），请重新扫码登录`
	};
	if (!response.ok) return {
		kind: "failed",
		error: `豆包签到接口 HTTP ${String(response.status)}`
	};
	let payload;
	try {
		payload = await response.json();
	} catch {
		return {
			kind: "failed",
			error: "豆包签到接口返回的不是 JSON"
		};
	}
	if (payload === null || typeof payload !== "object") return {
		kind: "failed",
		error: "豆包签到接口返回了意外的结构"
	};
	const envelope = payload;
	const code = numberOf(envelope.code);
	if (code === CODE_LOGIN_INVALID) return {
		kind: "needs_login",
		error: "豆包登录已过期，请重新扫码登录一次"
	};
	if (code === CODE_SYSTEM_ERROR) {
		armCampaignCooldown(`系统错误 ${String(code)}`);
		return {
			kind: "failed",
			error: `豆包签到接口返回「系统错误」（${String(code)}）：上游拒绝了这次领取，多为账号级风控，已暂停 ${String(Math.round(CAMPAIGN_COOLDOWN_MS / 6e4))} 分钟。不是账号没有该活动。`
		};
	}
	if (code !== 0) {
		const hint = textOf(envelope.msg) ?? textOf(envelope.message) ?? "";
		return {
			kind: "failed",
			error: `豆包签到接口返回异常：${hint === "" ? "无错误信息" : hint}（code ${String(code ?? "?")}）`
		};
	}
	const data = envelope.data;
	return {
		kind: "json",
		body: data !== null && typeof data === "object" ? data : {}
	};
}
/**
* Task kinds that mean "the daily check-in".
*
* Two spellings are accepted because the panel is the only place that names it
* and a rename upstream must not read as "this account has no check-in" -- the
* one answer that would make the card hide the button forever with no error.
*/
const DAILY_TASK_KINDS = /* @__PURE__ */ new Set(["daily_signin", "daily_checkin"]);
function dailyOf(body) {
	const tasks = Array.isArray(body.tasks) ? body.tasks : [];
	for (const entry of tasks) {
		if (entry === null || typeof entry !== "object") continue;
		const task = entry;
		if (typeof task.task_kind !== "string" || !DAILY_TASK_KINDS.has(task.task_kind)) continue;
		const daily = task.daily_checkin ?? task.daily_signin;
		if (daily !== null && daily !== void 0 && typeof daily === "object") return daily;
		return {};
	}
}
function rewardOf(daily) {
	const reward = daily.reward;
	if (reward === null || reward === void 0 || typeof reward !== "object") return {
		amount: null,
		type: null
	};
	const value = reward;
	return {
		amount: numberOf(value.reward_amount),
		type: textOf(value.reward_type)
	};
}
/**
* Panel state is account-scoped. A single global cache showed A's "已签到" after
* an automatic switch to B, and a single settledDay suppressed B's scheduler run.
* Session ids are used only as in-memory keys and are never logged or returned.
*/
const cachedByAccount = /* @__PURE__ */ new Map();
const claimedDayByAccount = /* @__PURE__ */ new Map();
const inFlightByAccount = /* @__PURE__ */ new Map();
const CHECKIN_ACCOUNT_CACHE_LIMIT = 32;
function checkinAccountKey(credentials) {
	if (!credentials.ok) return "signed-out";
	return credentials.pairs.get("sessionid") ?? credentials.pairs.get("sessionid_ss") ?? credentials.header;
}
function rememberAccountValue(map, key, value) {
	map.delete(key);
	map.set(key, value);
	if (map.size <= CHECKIN_ACCOUNT_CACHE_LIMIT) return;
	const oldest = map.keys().next().value;
	if (oldest !== void 0) map.delete(oldest);
}
/** Forget the cache. Used by account switching, the card's claim and by tests. */
function invalidateCheckinCache() {
	cachedByAccount.clear();
	claimedDayByAccount.clear();
	inFlightByAccount.clear();
	lastCampaignAt = 0;
	campaignBlockedUntil = 0;
}
function view(outcome, day, extra = {}) {
	return {
		ok: outcome === "claimed" || outcome === "already",
		outcome,
		continuousDays: null,
		checkedInToday: null,
		rewardAmount: null,
		rewardType: null,
		totalAmount: null,
		day,
		fetchedAt: Date.now(),
		error: null,
		...extra
	};
}
/** Read the panel. Cached for {@link CHECKIN_STATUS_TTL_MS} unless `force`. */
async function readDoubaoCheckin(options = {}) {
	const now = Date.now();
	const day = beijingDayKey(now);
	const credentials = options.credentials ?? loadDoubaoCredentials();
	const accountKey = checkinAccountKey(credentials);
	const cached = cachedByAccount.get(accountKey);
	if (options.force !== true && claimedDayByAccount.get(accountKey) === day && cached !== void 0) return cached;
	if (options.force !== true && cached !== void 0 && now - cached.fetchedAt < 6e4) return cached;
	const pending = inFlightByAccount.get(accountKey);
	if (pending !== void 0) return pending;
	const run = (async () => {
		const reply = await postCampaign(CHECKIN_DETAIL_ENDPOINT, { campaign_group_code: CHECKIN_CAMPAIGN_GROUP }, credentials);
		if (reply.kind === "sealed") return view("sealed", day, { error: reply.error });
		if (reply.kind === "needs_login") return view("needs_login", day, { error: reply.error });
		if (reply.kind === "no_task") return view("no_task", day, { error: reply.error });
		if (reply.kind === "failed") return view("failed", day, { error: reply.error });
		const daily = dailyOf(reply.body);
		if (daily === void 0) return view("no_task", day, { error: "豆包账号里没有「每日签到」任务（企业 / 飞书账号没有这个玩法）" });
		const reward = rewardOf(daily);
		const checkedInToday = daily.checked_in_today === true;
		const progress = reply.body.progress;
		return view(checkedInToday ? "already" : "pending", day, {
			continuousDays: numberOf(daily.continuous_days),
			checkedInToday,
			rewardAmount: reward.amount,
			rewardType: reward.type,
			totalAmount: numberOf(progress !== null && typeof progress === "object" ? progress.total_amount : void 0),
			error: checkedInToday ? null : "今日还未领取"
		});
	})();
	inFlightByAccount.set(accountKey, run);
	try {
		const result = await run;
		if (result.ok || result.outcome === "pending" || result.outcome === "no_task") rememberAccountValue(cachedByAccount, accountKey, result);
		return result;
	} finally {
		if (inFlightByAccount.get(accountKey) === run) inFlightByAccount.delete(accountKey);
	}
}
function checkinErrorMessage(error) {
	const message = error instanceof Error ? error.message : String(error);
	return message === "" ? "未知错误" : message.slice(0, 300);
}
/**
* Read the signed-in account id over HTTP, best-effort.
*
* The browser flow compares this id before and after the click, so a session
* that was silently swapped for another account can never claim on the wrong
* one. When the read fails the flow still verifies that the page is signed in
* and that the id stayed stable across the claim.
*/
async function readAccountUserId(credentials) {
	try {
		const response = await fetch(`${CHECKIN_ORIGIN}/passport/account/info/v2/?aid=497858&device_platform=web`, {
			method: "GET",
			headers: buildHeaders(credentials, { accept: "application/json" }),
			signal: AbortSignal.timeout(5e3),
			redirect: "error"
		});
		if (!response.ok) return void 0;
		const body = await response.json();
		const raw = body.data?.user_id_str ?? body.data?.user_id ?? body.data?.uid;
		if (typeof raw === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(raw)) return raw;
		if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return String(raw);
	} catch {}
}
/**
* Claim today's grant through the official page in a disposable browser.
*
* The direct claim endpoint is never called: alone it is refused with
* `710010702`, because the page's own flow reports the click before claiming
* and the upstream rejects a synthesised click. The browser module forwards
* exactly one real click's claim; this function only maps its result.
*
* The follow-up HTTP panel read is best-effort enrichment (streak, lifetime
* total) and never turns a confirmed claim into an error.
*/
async function claimDoubaoCheckin() {
	const day = beijingDayKey();
	const credentials = loadDoubaoCredentials();
	const accountKey = checkinAccountKey(credentials);
	if (!credentials.ok) return view("needs_login", day, { error: credentials.reason ?? "还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。" });
	const expectedUserId = await readAccountUserId(credentials);
	const fingerprint = readBrowserFingerprint();
	let result;
	try {
		result = await claimCheckinWithBrowser({
			session: {
				cookie: credentials.header,
				...fingerprint?.userAgent !== void 0 ? { userAgent: fingerprint.userAgent } : {}
			},
			...expectedUserId !== void 0 ? { expectedUserId } : {},
			directory: checkinBrowserDir(),
			timeoutMs: CHECKIN_BROWSER_TIMEOUT_MS
		});
	} catch (error) {
		if (error instanceof CheckinBrowserError) {
			if (error.code === "RISK_CONTROL" || error.code === "RATE_LIMITED") armCampaignCooldown(`${error.code}：${error.message}`);
			if (error.code === "SESSION_EXPIRED" || error.code === "IDENTITY_INCOMPLETE") return view("needs_login", day, { error: error.message });
			return view("failed", day, { error: error.message });
		}
		return view("failed", day, { error: checkinErrorMessage(error) });
	}
	if (result.status === "unavailable") return view("no_task", day, { error: "豆包没有向这个账号提供「每日签到」任务（企业 / 飞书账号没有这个玩法）" });
	const outcome = result.status === "claimed" ? "claimed" : "already";
	clearCheckinCooldown();
	invalidateCheckinCache();
	const enriched = await readDoubaoCheckin({
		force: true,
		credentials
	}).then((fresh) => fresh.checkedInToday === null ? void 0 : fresh).catch(() => void 0);
	const claimed = view(outcome, day, {
		continuousDays: enriched?.continuousDays ?? null,
		checkedInToday: true,
		rewardAmount: result.reward ?? enriched?.rewardAmount ?? null,
		rewardType: enriched?.rewardType ?? "quota_grant",
		totalAmount: enriched?.totalAmount ?? null
	});
	rememberAccountValue(cachedByAccount, accountKey, claimed);
	rememberAccountValue(claimedDayByAccount, accountKey, day);
	return claimed;
}
/**
* Claim once per Beijing day, while enabled.
*
* The scheduler keeps NO on-disk "done today" flag, on purpose: the panel itself
* says whether today is claimed, so a restart mid-day simply looks again and
* finds either a job to do or `already`. Persisting the flag would add a second
* source of truth that is wrong in exactly the case that matters -- a day having
* rolled over while the host was off.
*
* Skips are outcomes, not silence:
*   - disabled       -> no request at all
*   - settled today  -> claimed / already / needs_login / no_task are not retried
*   - failed         -> RETRIED on the next tick, because that is usually transient
*
* `needs_login` is deliberately settled: no amount of retrying mints a session,
* and an hourly failure would only bury the one message that tells the user what
* to do.
*/
function startDoubaoAutoCheckin(deps) {
	const tickMs = deps.tickMs ?? 6e5;
	const firstTickMs = deps.firstTickMs ?? 45e3;
	const maxAttempts = deps.maxAttempts ?? 3;
	const retryGapMs = deps.retryGapMs ?? 36e5;
	const settledDayByAccount = /* @__PURE__ */ new Map();
	let stopped = false;
	let timer;
	let attemptsDay;
	let attemptsAccountKey;
	let attempts = 0;
	let lastAttemptAt = 0;
	let lastFailed = false;
	const sweep = async () => {
		if (stopped) return null;
		if (!deps.enabled()) return null;
		const day = beijingDayKey();
		const accountKey = checkinAccountKey(loadDoubaoCredentials());
		if (settledDayByAccount.get(accountKey) === day) return null;
		if (attemptsDay !== day || attemptsAccountKey !== accountKey) {
			attemptsDay = day;
			attemptsAccountKey = accountKey;
			attempts = 0;
			lastFailed = false;
		}
		if (attempts >= maxAttempts) return null;
		if (lastFailed && Date.now() - lastAttemptAt < retryGapMs) return null;
		attempts += 1;
		lastAttemptAt = Date.now();
		const result = await claimDoubaoCheckin().catch(() => view("failed", day, { error: "claim threw" }));
		if (result.outcome === "claimed" || result.outcome === "already") recordActivity({
			category: "checkin",
			outcome: "success",
			title: result.outcome === "claimed" ? "自动签到成功" : "自动签到已领取",
			detail: result.rewardAmount === null ? result.day : `${result.day} · +${result.rewardAmount}`,
			source: "auto"
		});
		else if (result.outcome === "failed") recordActivity({
			category: "checkin",
			outcome: "error",
			title: "自动签到失败",
			detail: result.error ?? "failed",
			suggestion: "稍后会自动重试；连续失败可在豆包客户端确认登录态。",
			source: "auto"
		});
		deps.onResult?.(result);
		lastFailed = result.outcome === "failed";
		if (result.outcome !== "failed") rememberAccountValue(settledDayByAccount, accountKey, day);
		return result;
	};
	const schedule = (delay) => {
		if (stopped) return;
		timer = setTimeout(() => {
			sweep().finally(() => schedule(tickMs));
		}, delay);
		timer.unref?.();
	};
	schedule(firstTickMs);
	return {
		stop: () => {
			stopped = true;
			if (timer !== void 0) clearTimeout(timer);
			timer = void 0;
		},
		runNow: sweep
	};
}
//#endregion
//#region src/doubao-status.ts
/** Route path, relative to the plugin mount point. */
const DOUBAO_QUOTA_PATH = "/plugins/dsh-connect-doubao-diy/quota";
/** Route serving the model checklist's catalog. */
const DOUBAO_CATALOG_PATH = "/plugins/dsh-connect-doubao-diy/catalog";
/** Route serving live runtime session & token usage statistics. */
const DOUBAO_STATS_PATH = "/plugins/dsh-connect-doubao-diy/stats";
/** Route for the daily check-in panel: GET reads it, POST claims today's grant. */
const DOUBAO_CHECKIN_PATH = "/plugins/dsh-connect-doubao-diy/checkin";
/** Account registry: GET lists, POST mutates (activate / pool / export / import…). */
const DOUBAO_ACCOUNTS_PATH = "/plugins/dsh-connect-doubao-diy/accounts";
/** Activity log: GET lists, POST clears. */
const DOUBAO_ACTIVITY_PATH = "/plugins/dsh-connect-doubao-diy/activity";
/**
* Image endpoint status: where the loopback images route actually landed.
*
* `imagegenPort` is a request, not a promise — a busy preferred port falls back
* to an ephemeral one. The card therefore reads the bound origin instead of
* echoing what the user typed, and a copy-paste into an image client's settings
* is correct rather than plausible.
*/
const DOUBAO_IMAGEGEN_PATH = "/plugins/dsh-connect-doubao-diy/imagegen";
/** Hostnames an inbound browser request may come from. */
const LOOPBACK_HOSTS = /* @__PURE__ */ new Set([
	"127.0.0.1",
	"localhost",
	"[::1]"
]);
/**
* A browser-sent Origin must be loopback. A page on an attacker origin that
* can reach the Harness server must not be able to read the user's quota.
*/
function loopbackOrigin(req) {
	const origin = req.headers.origin;
	if (origin === void 0 || origin.trim() === "") return true;
	try {
		const { hostname } = new URL(origin);
		return LOOPBACK_HOSTS.has(hostname) || hostname === "::1";
	} catch {
		return false;
	}
}
/** Host header must be loopback: a rebound name still sends its own Host. */
function loopbackHostHeader(req) {
	const host = req.headers.host;
	if (host === void 0 || host.trim() === "") return false;
	try {
		const { hostname } = new URL(`http://${host}`);
		return LOOPBACK_HOSTS.has(hostname) || hostname === "::1";
	} catch {
		return false;
	}
}
/**
* One gate for all four routes.
*
* Order matters: cheap header checks first, so a rejected request never reaches
* the filesystem or the credential store.
*/
function guard(req, res, options = {}) {
	if (!loopbackHostHeader(req)) {
		json(res, 403, { error: "host-not-loopback" });
		return false;
	}
	if (req.headers["sec-fetch-site"] === "cross-site") {
		json(res, 403, { error: "origin-not-trusted" });
		return false;
	}
	if (!loopbackOrigin(req)) {
		json(res, 403, { error: "origin-not-trusted" });
		return false;
	}
	if (options.write === true && req.headers["x-dsh-doubao-write"] === void 0) {
		json(res, 403, { error: "missing-write-header" });
		return false;
	}
	return true;
}
function json(res, status, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
		"cache-control": "no-store"
	});
	res.end(body);
}
/**
* Strip anything that could carry a secret or personal data out of an error.
* Upstream messages are quoted into the payload, so they are truncated and
* only the class is preserved.
*/
function safeMessage(error) {
	return (error?.message ?? "unknown error").slice(0, 200);
}
/**
* Build the quota view.
*
* An allow-list on purpose: every field here is a number or a plan name chosen
* by this function, never a passthrough of the upstream payload.
*/
/** Map one window into the card's shape; `undefined` means "not reported". */
function viewOf(window) {
	if (window === void 0) return null;
	const unknown = window.resetUnknown === true;
	return {
		usedPercent: window.usedPercent,
		remainingPercent: window.remainingPercent,
		resetsAt: unknown ? null : window.resetsAt,
		resetsInMs: unknown ? null : millisUntilReset(window),
		label: window.label ?? null,
		startsOnUse: window.startsOnUse === true,
		usedAmount: window.usedAmount ?? null,
		totalAmount: window.totalAmount ?? null
	};
}
const PROFILE_LOCATION_TTL_MS = 3e5;
let cachedProfile;
function cachedProfileLocation() {
	const now = Date.now();
	if (cachedProfile !== void 0 && now - cachedProfile.at < PROFILE_LOCATION_TTL_MS) return cachedProfile.value;
	const value = describeProfileLocation();
	cachedProfile = {
		at: now,
		value
	};
	return value;
}
async function doubaoQuotaView(options = {}) {
	const credentials = options.accountId === void 0 ? void 0 : loadAccountCredentials(options.accountId);
	const scoped = options.accountId === void 0 || credentials === void 0 ? {} : {
		accountId: options.accountId,
		credentials
	};
	const quota = await fetchQuota({
		...options.force === true ? { force: true } : {},
		...scoped
	});
	const monthly = findWindow(quota, "monthly");
	return {
		ok: quota.error === void 0,
		profile: cachedProfileLocation(),
		plan: quota.plan ?? null,
		exhausted: quota.exhausted,
		windows: {
			monthly: viewOf(monthly),
			incentive: quota.windows.filter((window) => window.type === "incentive").map((window) => viewOf(window)).filter((window) => window !== null)
		},
		available: remainingTotal(quota),
		fetchedAt: quota.fetchedAt,
		error: quota.error ?? null
	};
}
/** Route the card writes settings through. */
const DOUBAO_SAVE_PATH = "/plugins/dsh-connect-doubao-diy/__save";
/**
* The ONLY fields this route will write.
*
* A closed allow-list, not a schema derivation: deriving it would let a future
* schema addition quietly widen what the browser can write. Both entries are
* switches the user could already set by hand in `cordis.patch.yml`.
*
* `profileDir` used to be here for the card's folder picker. That picker is gone
* with the client-cookie path, and a field with no writer only invites a
* half-applied change: it would land on disk but reach nothing until a restart.
*/
const WRITABLE_FIELDS = /* @__PURE__ */ new Set([
	"enabledModelIds",
	"toolEmulation",
	"autoCheckin"
]);
/** Read and parse a JSON request body, bounded. */
async function readJsonBody(req, maxBytes = 65536) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > maxBytes) throw new Error("body too large");
		chunks.push(buffer);
	}
	if (chunks.length === 0) return void 0;
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
/**
* Register the settings READ/WRITE route.
*
* Why this exists at all: neither `settingsScope.set()` in the card nor
* `settings.mutate` in the host can persist this plugin — its fiber never
* reaches ACTIVE (see {@link SettingsLike}), so the host reports
* `No configurable plugin entry "dsh-connect-doubao-diy"` and drops the write.
* This route writes a JSON file the plugin owns instead, which is also the
* only copy the card can read back.
*
* Security posture matches the read routes: loopback Origin only, GET or POST
* only, a closed allow-list of two switches, no credential in the response.
*/
function registerDoubaoSaveRoute(ctx, deps) {
	return ctx.webServer.register({
		kind: "exact",
		path: DOUBAO_SAVE_PATH,
		handler: async (req, res) => {
			if (req.method !== "POST" && req.method !== "GET") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (!guard(req, res, { write: req.method === "POST" })) return;
			if (req.method === "GET") {
				try {
					json(res, 200, {
						ok: true,
						value: deps.read()
					});
				} catch (error) {
					json(res, 500, {
						ok: false,
						error: safeMessage(error)
					});
				}
				return;
			}
			try {
				const body = await readJsonBody(req);
				const field = body?.field;
				if (typeof field !== "string" || !WRITABLE_FIELDS.has(field)) {
					json(res, 400, { error: `field must be one of: ${[...WRITABLE_FIELDS].join(", ")}` });
					return;
				}
				const value = body?.value;
				if (!(field === "enabledModelIds" ? Array.isArray(value) && value.every((entry) => typeof entry === "string") : typeof value === "boolean")) {
					json(res, 400, { error: `invalid value for ${field}` });
					return;
				}
				deps.write(field, value);
				deps.onApplied?.(field, value);
				json(res, 200, {
					ok: true,
					value: deps.read(),
					...deps.diagnostics === void 0 ? {} : { diagnostics: deps.diagnostics() }
				});
			} catch (error) {
				json(res, 500, {
					ok: false,
					errorName: error?.name ?? "unknown",
					error: safeMessage(error)
				});
			}
		}
	});
}
/** Register the quota route. Returns a disposer. */
function registerDoubaoQuotaRoute(ctx, deps = {}) {
	return ctx.webServer.register({
		kind: "exact",
		path: DOUBAO_QUOTA_PATH,
		handler: async (req, res) => {
			if (req.method !== "GET" && req.method !== "POST") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (!guard(req, res, { write: req.method === "POST" })) return;
			const force = req.method === "POST";
			const accountId = new URL(req.url ?? "/", "http://loopback").searchParams.get("account") ?? void 0;
			if (force) {
				invalidateQuotaCache(accountId);
				deps.onRefresh?.();
			}
			try {
				json(res, 200, await doubaoQuotaView({
					...force ? { force: true } : {},
					...accountId === void 0 ? {} : { accountId }
				}));
			} catch (error) {
				json(res, 500, { error: safeMessage(error) });
			}
		}
	});
}
/** Register the shared catalog read and its explicit refresh action. */
function registerDoubaoCatalogRoute(ctx, deps = {}) {
	return ctx.webServer.register({
		kind: "exact",
		path: DOUBAO_CATALOG_PATH,
		handler: async (req, res) => {
			if (req.method !== "GET" && req.method !== "POST") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (!guard(req, res, { write: req.method === "POST" })) return;
			if (req.method === "POST") {
				if (deps.refreshModels === void 0) invalidateDiscovery();
				else await deps.refreshModels();
				deps.onRefreshed?.();
			}
			const models = deps.modelsProvider === void 0 ? void 0 : deps.modelsProvider();
			json(res, 200, {
				ok: true,
				models: doubaoCatalogEntries(models),
				error: null
			});
		}
	});
}
/**
* Register the daily check-in route, the mirror of the auth route.
*
* GET reads the panel (no write, no side effect). POST claims today's grant, so
* it needs the write marker exactly like the other writes do -- a cross-origin
* page must not be able to spend someone's daily claim from a stray tab.
*
* GET is honest about a failed claim: the POST that just failed is worth
* re-reading, because the failure may be the very thing that landed the grant
* (a timeout after the server accepted it is indistinguishable from one before
* it, and only a read settles which happened).
*/
function registerDoubaoCheckinRoute(ctx, deps = {}) {
	return ctx.webServer.register({
		kind: "exact",
		path: DOUBAO_CHECKIN_PATH,
		handler: async (req, res) => {
			if (req.method !== "GET" && req.method !== "POST") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (!guard(req, res, { write: req.method === "POST" })) return;
			try {
				if (req.method === "GET") {
					json(res, 200, await readDoubaoCheckin());
					return;
				}
				const claimed = await claimDoubaoCheckin();
				if (claimed.outcome === "claimed" || claimed.outcome === "already") {
					deps.onClaimed?.(claimed.outcome);
					recordActivity({
						category: "checkin",
						outcome: "success",
						title: claimed.outcome === "claimed" ? "每日签到成功" : "每日签到已领取",
						detail: claimed.rewardAmount === null ? claimed.day : `${claimed.day} · +${claimed.rewardAmount}`,
						source: "manual"
					});
				} else if (claimed.outcome !== "pending" && claimed.outcome !== "sealed") recordActivity({
					category: "checkin",
					outcome: "error",
					title: "每日签到失败",
					detail: claimed.error ?? claimed.outcome,
					errorCode: claimed.outcome,
					suggestion: claimed.outcome === "needs_login" ? "重新登录后再试一次。" : void 0,
					source: "manual"
				});
				json(res, 200, claimed);
			} catch (error) {
				json(res, 500, { error: safeMessage(error) });
			}
		}
	});
}
/** Route the card reads the session state through, and starts a sign-in on. */
const DOUBAO_AUTH_PATH = "/plugins/dsh-connect-doubao-diy/auth";
/**
* Read the expiry out of `sid_guard`.
*
* Format: `sessionid|issued_epoch|ttl_seconds|"Mon, 07 Dec 2026 ..."`. The
* 30-day TTL is absolute, not sliding — verified 2026-11-07: hitting the
* account endpoint leaves this cookie byte-identical, so this instant is the
* real deadline and the card can count on it.
*/
function authExpiryOf(pairs) {
	const raw = pairs.get("sid_guard");
	if (raw === void 0) return null;
	const parts = raw.replace(/%7C/gi, "|").replace(/%2C/gi, ",").replace(/%3A/gi, ":").split("|");
	if (parts.length < 3) return null;
	const issued = Number(parts[1]);
	const ttl = Number(parts[2]);
	if (!Number.isFinite(issued) || !Number.isFinite(ttl) || issued <= 0) return null;
	return (issued + ttl) * 1e3;
}
/** Build the session view for the card. */
function authView() {
	const credentials = loadDoubaoCredentials();
	const expiresAt = credentials.ok ? authExpiryOf(credentials.pairs) : null;
	return {
		ok: true,
		signedIn: credentials.ok,
		expiresAt,
		daysLeft: expiresAt === null ? null : Math.max(0, Math.round((expiresAt - Date.now()) / 864e5)),
		detail: credentials.ok ? null : credentials.reason ?? null
	};
}
/**
* Register the session route.
*
* GET reads the state. POST accepts exactly `{"action":"login"}` and runs the
* browser sign-in — nothing else, because a body that merely fails to parse
* must not be read as "log in": a typo would open a sign-in window.
*
* POST is a WRITE (it replaces the sealed session), so it requires the same
* `x-dsh-doubao-write` header as every other write on this plugin — a hostile
* tab must not be able to make the user's browser open a sign-in window.
*
* The login is long-running on purpose: a Chromium window stays open until the
* user finishes the scan. The request is held open rather than polled so a
* failure has exactly one place to be reported.
*/
/**
* The browser-login scan currently running, if any.
*
* Module-level on purpose: the guard is about THIS process's single Chromium
* profile, not about one route handler instance. See the POST /auth branch.
*/
let loginInFlight;
function registerDoubaoAuthRoute(ctx, deps = {}) {
	return ctx.webServer.register({
		kind: "exact",
		path: DOUBAO_AUTH_PATH,
		handler: async (req, res) => {
			if (req.method !== "GET" && req.method !== "POST") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (!guard(req, res, { write: req.method === "POST" })) return;
			if (req.method === "GET") {
				try {
					json(res, 200, authView());
				} catch (error) {
					json(res, 200, {
						ok: false,
						signedIn: false,
						expiresAt: null,
						daysLeft: null,
						detail: safeMessage(error)
					});
				}
				return;
			}
			let body;
			try {
				body = await readJsonBody(req);
			} catch (error) {
				json(res, 400, { error: safeMessage(error) });
				return;
			}
			if ((body ?? {}).action !== "login") {
				json(res, 400, { error: "action must be \"login\"" });
				return;
			}
			let result;
			try {
				if (loginInFlight === void 0) loginInFlight = browserLogin().finally(() => {
					loginInFlight = void 0;
				});
				result = await loginInFlight;
			} catch (error) {
				json(res, 200, {
					...authView(),
					signedIn: false,
					detail: safeMessage(error)
				});
				return;
			}
			if (result.ok !== true || result.pairs === void 0) {
				json(res, 200, {
					...authView(),
					signedIn: false,
					detail: result.reason ?? "浏览器登录未完成"
				});
				return;
			}
			try {
				saveBrowserCredentials(result.pairs);
				const registered = await registerLoggedInAccount(result.pairs);
				if (registered.ok !== true) recordActivity({
					category: "account",
					outcome: "error",
					title: "账号列表写入失败",
					detail: registered.error,
					suggestion: "本次登录仍保存在旧凭据文件中，可继续使用；重启后再试一次。"
				});
				invalidateCredentialCache();
				invalidateAccountCredentialCache();
				invalidateRenewals();
				invalidateQuotaCache();
				invalidateDiscovery();
				deps.onSignedIn?.();
				json(res, 200, authView());
			} catch (error) {
				json(res, 200, {
					...authView(),
					signedIn: false,
					detail: `登录成功但凭据保存失败：${safeMessage(error)}`
				});
			}
		}
	});
}
/**
* Register the runtime session & token usage statistics route.
*
* GET returns aggregate counts, per-model breakdown, opaque session summaries,
* and last-turn telemetry (including upstream `context_window_usage` when
* reported). POST `{"action":"reset"}` clears accumulated counters.
*/
/**
* `GET /plugins/dsh-connect-doubao-diy/imagegen` — read-only status of the
* OpenAI-shaped image endpoint this plugin can serve.
*
* Reports the ACTUAL bound origin (a configured port may have fallen back), and
* whether the route is open at all. Never echoes the token: the card already
* knows what it saved, and a status route that returns a secret is a route that
* leaks it to anything that can read the response.
*/
function registerDoubaoImagegenRoute(ctx, deps) {
	return ctx.webServer.register({
		kind: "exact",
		path: DOUBAO_IMAGEGEN_PATH,
		handler: async (req, res) => {
			if (req.method !== "GET") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (!guard(req, res)) return;
			try {
				const view = deps.status();
				json(res, 200, {
					ok: true,
					enabled: view.enabled,
					origin: view.origin ?? null,
					path: "/v1/images/generations"
				});
			} catch (error) {
				json(res, 500, {
					ok: false,
					error: safeMessage(error)
				});
			}
		}
	});
}
function registerDoubaoStatsRoute(ctx, deps) {
	return ctx.webServer.register({
		kind: "exact",
		path: DOUBAO_STATS_PATH,
		handler: async (req, res) => {
			if (req.method !== "GET" && req.method !== "POST") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (!guard(req, res, { write: req.method === "POST" })) return;
			if (req.method === "GET") {
				try {
					json(res, 200, deps.read());
				} catch (error) {
					json(res, 500, {
						ok: false,
						error: safeMessage(error)
					});
				}
				return;
			}
			let body;
			try {
				body = await readJsonBody(req);
			} catch (error) {
				json(res, 400, { error: safeMessage(error) });
				return;
			}
			if ((body ?? {}).action !== "reset") {
				json(res, 400, { error: "action must be \"reset\"" });
				return;
			}
			try {
				deps.reset?.();
				json(res, 200, deps.read());
			} catch (error) {
				json(res, 500, {
					ok: false,
					error: safeMessage(error)
				});
			}
		}
	});
}
function accountQuota(id) {
	const quota = peekQuota(void 0, id);
	if (quota === void 0) return null;
	return {
		available: remainingTotal(quota),
		exhausted: quota.exhausted,
		plan: quota.plan ?? null,
		error: quota.error ?? null,
		fetchedAt: quota.fetchedAt
	};
}
function accountsView() {
	const list = listAccounts();
	return {
		ok: list.ok,
		accounts: list.accounts.map((account) => ({
			...account,
			quota: accountQuota(account.id)
		})),
		activeAccountId: list.activeAccountId,
		autoSwitch: list.autoSwitch,
		poolIds: list.poolIds,
		error: list.error ?? null
	};
}
/**
* Register the account list / switch / pool / backup route.
*
* Every mutation is a POST carrying the same non-simple write header as the
* settings route, so a hostile tab cannot reorder the user's accounts. The
* response is an allow-list view: ids, labels, booleans and cached quota
* numbers — never a cookie or a sealed blob.
*/
function registerDoubaoAccountsRoute(ctx, deps = {}) {
	return ctx.webServer.register({
		kind: "exact",
		path: DOUBAO_ACCOUNTS_PATH,
		handler: async (req, res) => {
			if (req.method !== "GET" && req.method !== "POST") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (!guard(req, res, { write: req.method === "POST" })) return;
			if (req.method === "GET") {
				json(res, 200, accountsView());
				return;
			}
			let body;
			try {
				body = await readJsonBody(req, 22e5);
			} catch (error) {
				json(res, 400, {
					ok: false,
					error: safeMessage(error)
				});
				return;
			}
			const payload = body ?? {};
			const action = payload.action;
			try {
				if (action === "refresh") {
					const list = listAccounts();
					prefetchAccountCredentials();
					for (const account of list.accounts) {
						if (!account.signedIn) continue;
						const credentials = loadAccountCredentials(account.id);
						if (credentials === void 0) continue;
						await fetchQuota({
							force: true,
							accountId: account.id,
							credentials
						});
					}
					json(res, 200, accountsView());
					return;
				}
				if (action === "activate") {
					if (typeof payload.id !== "string") throw new Error("缺少账号 id");
					const result = setActiveAccount(payload.id);
					if (!result.ok) {
						json(res, 400, {
							ok: false,
							error: result.error
						});
						return;
					}
					invalidateQuotaCache(payload.id);
					deps.onChanged?.();
					json(res, 200, accountsView());
					return;
				}
				if (action === "rename") {
					if (typeof payload.id !== "string" || typeof payload.label !== "string") throw new Error("缺少 id 或备注");
					const result = renameAccount(payload.id, payload.label);
					if (!result.ok) {
						json(res, 400, {
							ok: false,
							error: result.error
						});
						return;
					}
					json(res, 200, accountsView());
					return;
				}
				if (action === "remove") {
					if (typeof payload.id !== "string") throw new Error("缺少账号 id");
					const result = removeAccount(payload.id);
					if (!result.ok) {
						json(res, 400, {
							ok: false,
							error: result.error
						});
						return;
					}
					invalidateQuotaCache();
					invalidateAccountCredentialCache();
					deps.onChanged?.();
					json(res, 200, accountsView());
					return;
				}
				if (action === "pool") {
					if (!Array.isArray(payload.ids) || payload.ids.some((id) => typeof id !== "string")) throw new Error("ids 必须是字符串数组");
					const result = setAccountPool({
						ids: payload.ids,
						autoSwitch: payload.autoSwitch === true
					});
					if (!result.ok) {
						json(res, 400, {
							ok: false,
							error: result.error
						});
						return;
					}
					json(res, 200, accountsView());
					return;
				}
				if (action === "export") {
					const { backup, skipped } = exportAccounts();
					recordActivity({
						category: "account",
						outcome: skipped === 0 ? "success" : "partial",
						title: "导出账号备份",
						detail: `已导出 ${backup.accounts.length} 个账号${skipped > 0 ? `，跳过 ${skipped} 个未登录账号` : ""}`,
						suggestion: "备份含明文 Cookie，请只保存在自己的设备上，用完及时删除。"
					});
					json(res, 200, {
						ok: true,
						backup,
						skipped
					});
					return;
				}
				if (action === "import") {
					const result = await importAccounts(payload.backup);
					invalidateQuotaCache();
					invalidateAccountCredentialCache();
					deps.onChanged?.();
					json(res, result.ok ? 200 : 400, result);
					return;
				}
				json(res, 400, {
					ok: false,
					error: "未知 action"
				});
			} catch (error) {
				json(res, 500, {
					ok: false,
					error: safeMessage(error)
				});
			}
		}
	});
}
/** Register the activity log route: GET lists, POST clears. */
function registerDoubaoActivityRoute(ctx) {
	return ctx.webServer.register({
		kind: "exact",
		path: DOUBAO_ACTIVITY_PATH,
		handler: async (req, res) => {
			if (req.method !== "GET" && req.method !== "POST") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (!guard(req, res, { write: req.method === "POST" })) return;
			if (req.method === "GET") {
				const url = new URL(req.url ?? "/", "http://loopback");
				const limit = Number(url.searchParams.get("limit") ?? "50");
				const onlyErrors = url.searchParams.get("errors") === "1";
				json(res, 200, {
					ok: true,
					entries: listActivities({
						limit: Number.isFinite(limit) ? limit : 50,
						onlyErrors
					})
				});
				return;
			}
			let body;
			try {
				body = await readJsonBody(req);
			} catch (error) {
				json(res, 400, {
					ok: false,
					error: safeMessage(error)
				});
				return;
			}
			if (body?.action !== "clear") {
				json(res, 400, {
					ok: false,
					error: "action must be \"clear\""
				});
				return;
			}
			clearActivities();
			json(res, 200, {
				ok: true,
				entries: []
			});
		}
	});
}
//#endregion
export { imagegenTokenOk as A, estimateMessageTokens as B, pruneImageCache as C, ImagegenDownloadError as D, IMAGEGEN_PATH as E, DoubaoStatsTracker as F, DOUBAO_STREAM_IDLE_TIMEOUT_MS as G, estimateToolsTokens as H, buildPrompt as I, fitPromptToByteBudget as L, sniffImageType as M, validPrompt as N, downloadImageBytes as O, DOUBAO_STATS_MAX_SESSIONS as P, clearTokenEstimateCache as R, overflowIfOversized as S, IMAGEGEN_MAX_IMAGES as T, resolveChatUsage as U, estimateTextTokens as V, tokenEstimateCacheSize as W, registerDoubaoSaveRoute as _, DOUBAO_IMAGEGEN_PATH as a, startDoubaoAutoCheckin as b, DOUBAO_STATS_PATH as c, registerDoubaoActivityRoute as d, registerDoubaoAuthRoute as f, registerDoubaoQuotaRoute as g, registerDoubaoImagegenRoute as h, DOUBAO_CATALOG_PATH as i, parseImagesBody as j, imageToDataItem as k, doubaoQuotaView as l, registerDoubaoCheckinRoute as m, DOUBAO_ACTIVITY_PATH as n, DOUBAO_QUOTA_PATH as o, registerDoubaoCatalogRoute as p, DOUBAO_AUTH_PATH as r, DOUBAO_SAVE_PATH as s, DOUBAO_ACCOUNTS_PATH as t, registerDoubaoAccountsRoute as u, registerDoubaoStatsRoute as v, IMAGEGEN_ALT_PATH as w, createDoubaoShim as x, invalidateCheckinCache as y, estimateContentTokens as z };
