#!/usr/bin/env node
import { $t as listProjects, Dr as isKnownModelId, F as fetchQuota, H as quotaAmounts, I as findWindow, In as loadDoubaoCredentials, L as formatDuration, O as liveModels, Or as isTaskModel, Tr as findReasoningLevel, U as quotaResetPhrase, Ut as ensureProject, X as installAccountProvider, b as projectIdOf, en as probeAccount, in as streamChat, j as refreshDiscovery, lr as DOUBAO_MODELS, t as readStoredSettings, vt as DoubaoUpstreamError, wr as findDoubaoModel, x as projectNameOf, z as millisUntilReset } from "./doubao-store-Cj6zcPC3.js";
//#region src/cli-probe.ts
/**
* Doubao smoke probe.
*
* Runs one real completion against the Doubao upstream with the Doubao app
* closed, then reports the reply together with both quota windows.
*
*   node lib/cli-probe.js --prompt "hi" --json
*
* This sends exactly one inference request. It never retries: a risk-control
* challenge is reported, not worked around, because retrying an automated call
* against a slider CAPTCHA makes the challenge stricter.
*
* Credentials are read into memory only and are never printed.
*/
function parseArgs(argv) {
	const options = {
		prompt: "hi",
		json: false,
		deepThink: false,
		timeoutMs: 12e4
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--prompt" || arg === "-p") options.prompt = argv[++i] ?? options.prompt;
		else if (arg === "--json") options.json = true;
		else if (arg === "--deep-think") options.deepThink = true;
		else if (arg === "--model" || arg === "-m") options.modelKey = argv[++i] ?? options.modelKey;
		else if (arg === "--thinking" || arg === "-t") {
			const value = argv[++i];
			if (value !== "low" && value !== "mid" && value !== "high") throw new Error(`--thinking expects low|mid|high, got "${value}"`);
			options.reasoningLevel = value;
		} else if (arg === "--project") options.projectId = argv[++i] ?? options.projectId;
		else if (arg === "--project-name") options.projectName = argv[++i] ?? options.projectName;
		else if (arg === "--timeout") options.timeoutMs = Number(argv[++i]) || options.timeoutMs;
		else if (arg === "--help" || arg === "-h") {
			process.stdout.write(`Usage: cli-probe [--prompt <text>] [--model <key>] [--thinking <low|mid|high>]
                 [--project <id>] [--project-name <name>] [--json] [--timeout <ms>]

  --project       豆包「项目」id：新会话直接建在该项目内（默认读 DSH_DOUBAO_PROJECT_ID）
  --project-name  豆包「项目」名称：按名字查找，找不到就新建（默认读 DSH_DOUBAO_PROJECT_NAME）
  --model      any real model_item_key. Built-in keys:
               ${DOUBAO_MODELS.map((m) => `${m.id} (${m.name})`).join(", ")}\n               Third-party keys published by the live menu (person-…, e.g.\n               person-deepseek-v4-1-flash-261017) also work; \`doctor\` lists them all.\n  --thinking   reasoning effort; default matches the desktop app
`);
			process.exit(0);
		}
	}
	return options;
}
function fmt(value) {
	return typeof value === "string" ? value : JSON.stringify(value);
}
async function main() {
	const options = parseArgs(process.argv.slice(2));
	const out = options.json ? (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n") : (v) => process.stdout.write(fmt(v) + "\n");
	installAccountProvider();
	const credentials = loadDoubaoCredentials();
	if (!credentials.ok) {
		out(options.json ? {
			ok: false,
			stage: "credentials",
			error: credentials.reason
		} : `FAIL credentials: ${credentials.reason}`);
		return 2;
	}
	out(options.json ? {
		event: "credentials",
		ok: true,
		cookieCount: credentials.pairs.size,
		source: "browser"
	} : `credentials: ${credentials.pairs.size} cookies in the sealed browser session`);
	const account = await probeAccount(credentials);
	out(options.json ? {
		event: "account",
		...account
	} : `account: ${account.ok ? "signed in" : account.detail}`);
	if (!account.ok) {
		out(options.json ? {
			ok: false,
			stage: "account",
			error: account.detail
		} : `FAIL account: ${account.detail}`);
		return 3;
	}
	const quota = await fetchQuota({ force: true });
	const describeWindow = (window) => {
		if (window === void 0) return "not offered by this plan";
		return `${window.usedPercent}% used, ${quotaResetPhrase(window)}`;
	};
	const describeGrant = (window) => {
		if (window === void 0) return "none";
		return `${window.label ?? "bonus"}: ${quotaAmounts(window, " / ")} used, ${formatDuration(millisUntilReset(window))} to expiry`;
	};
	const monthly = findWindow(quota, "monthly");
	const grant = findWindow(quota, "incentive");
	out(options.json ? {
		event: "quota",
		plan: quota.plan ?? null,
		planActive: quota.planActive ?? null,
		exhausted: quota.exhausted,
		monthly: monthly ? {
			usedPercent: monthly.usedPercent,
			remainingPercent: monthly.remainingPercent,
			resetsIn: formatDuration(millisUntilReset(monthly))
		} : null,
		grant: grant ? {
			label: grant.label ?? null,
			usedPercent: grant.usedPercent,
			usedAmount: grant.usedAmount ?? null,
			totalAmount: grant.totalAmount ?? null,
			resetsIn: formatDuration(millisUntilReset(grant))
		} : null,
		error: quota.error ?? null
	} : [
		`quota: ${quota.plan ?? "unknown plan"}${quota.planActive === false ? " (inactive)" : ""}`,
		`  monthly quota : ${describeWindow(monthly)}`,
		`  bonus quota  : ${describeGrant(grant)}`
	].join("\n"));
	if (quota.exhausted) {
		out(options.json ? {
			ok: false,
			stage: "quota",
			error: "quota exhausted"
		} : "FAIL quota exhausted; no request sent");
		return 4;
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs);
	let live = liveModels();
	if (!isKnownModelId(options.modelKey)) try {
		live = await refreshDiscovery();
	} catch {}
	const requestedModel = findDoubaoModel(options.modelKey, live);
	const taskMode = requestedModel.taskMode === true || isTaskModel(requestedModel.id);
	const requestedLevel = findReasoningLevel(options.reasoningLevel);
	out(options.json ? {
		event: "request",
		model_item_key: requestedModel.id,
		model_name: requestedModel.name,
		reasoning_effort: requestedLevel.level,
		reasoning_level: requestedLevel.id,
		task_mode: taskMode,
		reasoning_verified: requestedLevel.verified
	} : `requesting: model=${requestedModel.id} (${requestedModel.name})  task=${taskMode ? "工作" : "对话"}  thinking=${requestedLevel.name}${requestedLevel.verified ? "" : " [unverified]"}`);
	const stored = readStoredSettings();
	const projectId = (options.projectId ?? process.env.DSH_DOUBAO_PROJECT_ID ?? projectIdOf(stored) ?? "").trim();
	const projectName = (options.projectName ?? process.env.DSH_DOUBAO_PROJECT_NAME ?? projectNameOf(stored) ?? "").trim();
	let projectBinding;
	let projectCreated = false;
	let projectBefore = null;
	if (projectId !== "" || projectName !== "") try {
		if (projectId !== "") {
			const target = (await listProjects(credentials)).find((project) => project.projectId === projectId);
			if (target === void 0) throw new Error(`项目 ${projectId} 不在账号的项目列表中`);
			projectBefore = target.conversationCount;
			projectBinding = {
				projectId,
				projectName: target.name
			};
		} else {
			const ensured = await ensureProject(credentials, projectName);
			projectBefore = ensured.project.conversationCount;
			projectCreated = ensured.created;
			projectBinding = {
				projectId: ensured.project.projectId,
				projectName: ensured.project.name
			};
		}
	} catch (error) {
		process.stderr.write(`project resolve failed: ${error.message}\n`);
	}
	try {
		const result = await streamChat(options.prompt, {
			...options.modelKey === void 0 ? {} : { modelKey: options.modelKey },
			...taskMode ? { taskMode: true } : {},
			...projectBinding === void 0 ? {} : { project: projectBinding },
			...options.reasoningLevel === void 0 ? {} : { reasoningLevel: options.reasoningLevel },
			signal: controller.signal,
			credentials,
			callbacks: { onEvent: (event) => {
				if (!options.json) process.stderr.write(`  event ${event}\n`);
			} }
		});
		let projectRow = projectBinding === void 0 ? null : {
			projectId: projectBinding.projectId,
			name: projectBinding.projectName ?? null,
			created: projectCreated,
			before: projectBefore,
			after: null,
			archived: null
		};
		if (projectBinding !== void 0 && result.conversationId !== void 0) try {
			const row = (await listProjects(credentials)).find((project) => project.projectId === projectBinding.projectId);
			if (projectRow !== null && row !== void 0) {
				projectRow.after = row.conversationCount;
				projectRow.archived = projectBefore === null ? null : row.conversationCount > projectBefore;
			}
		} catch (error) {
			process.stderr.write(`project verify failed: ${error.message}\n`);
		}
		out(options.json ? {
			event: "completion",
			ok: true,
			prompt: options.prompt,
			requested_model: requestedModel.id,
			reported_model_tag: result.model ?? null,
			reasoning_effort: requestedLevel.level,
			thinking: result.thinking,
			conversationId: result.conversationId ?? null,
			messageId: result.messageId ?? null,
			project: projectRow,
			text: result.text
		} : [
			"",
			"--- completion ---",
			`requested: ${requestedModel.id} (${requestedModel.name})`,
			`server tag: ${result.model ?? "not reported"}`,
			`thinking : ${result.thinking} (effort ${requestedLevel.level}${requestedLevel.verified ? "" : ", unverified"})`,
			`conversation: ${result.conversationId ?? "not reported"}`,
			`project  : ${projectRow === null ? "未配置" : `${projectRow.name ?? "?"} (${projectRow.projectId})${projectRow.created === true ? " 新建" : ""} 会话 ${projectRow.before ?? "?"}→${projectRow.after ?? "?"} ${projectRow.archived === true ? "已在项目内" : projectRow.archived === false ? "未落进项目" : "未核实"}`}`,
			`reply    : ${result.text}`
		].join("\n"));
		return 0;
	} catch (error) {
		if (error instanceof DoubaoUpstreamError) {
			out(options.json ? {
				ok: false,
				stage: "completion",
				code: error.code ?? null,
				rateLimited: error.rateLimited,
				error: error.message
			} : `FAIL completion${error.code ? ` [${error.code}]` : ""}: ${error.message}`);
			return error.rateLimited ? 5 : 1;
		}
		out(options.json ? {
			ok: false,
			stage: "completion",
			error: error.message
		} : `FAIL completion: ${error.message}`);
		return 1;
	} finally {
		clearTimeout(timer);
	}
}
process.stdout.setDefaultEncoding("utf8");
if (process.argv[1] && /cli-probe\.(js|ts|mjs)$/.test(process.argv[1])) main().then((code) => {
	process.exitCode = code;
}, (error) => {
	process.stderr.write(`probe crashed: ${error.message}\n`);
	process.exitCode = 1;
});
//#endregion
export { main };
