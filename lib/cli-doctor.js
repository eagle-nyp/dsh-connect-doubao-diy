#!/usr/bin/env node
import { l as doubaoQuotaView, o as DOUBAO_QUOTA_PATH, x as createDoubaoShim } from "./doubao-status-D0hlE00R.js";
import { $t as listProjects, En as CORE_AUTH_COOKIE_NAMES, F as fetchQuota, Ft as classifyDoubaoFailure, Gn as describeProfileLocation, H as quotaAmounts, I as findWindow, In as loadDoubaoCredentials, It as clearRiskCircuit, Jn as homeDir, L as formatDuration, Ln as restoreBrowserCredentials, Nn as hasQuarantinedBrowserCredentials, O as liveModels, On as REQUIRED_COOKIE_NAMES, Sn as readBrowserFingerprint, U as quotaResetPhrase, X as installAccountProvider, Yn as listDoubaoProfiles, _n as openOfficialChat, b as projectIdOf, bn as captureBrowserFingerprint, dr as DOUBAO_PROVIDER_DISPLAY_NAME, en as probeAccount, hn as browserRelayAvailable, j as refreshDiscovery, lr as DOUBAO_MODELS, t as readStoredSettings, ur as DOUBAO_PROVIDER, vt as DoubaoUpstreamError, w as discoverAllCachedModels, wn as writeBrowserFingerprint, x as projectNameOf, xr as discoverDoubaoModels, z as millisUntilReset } from "./doubao-store-Cj6zcPC3.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
//#region src/cli-doctor.ts
/**
* `doctor` — verify the whole stack end to end without spending inference quota.
*
*   node lib/cli-doctor.js
*   node lib/cli-doctor.js --json
*   node lib/cli-doctor.js --restore-login   put a revoked session back
*
* A session the server refused is quarantined (renamed `*.dead`) rather than
* deleted, because a single 401 does not prove the login is gone: a proxy, a
* risk-control false positive, or another account overwriting the jar all
* produce one. `--restore-login` is the human reading that decides otherwise.
*
* Four checks, each reported independently so one failure does not hide the
* rest:
*
*   1. credentials  the Doubao profile is found and the cookie jar decrypts
*   2. account      the server accepts that session
*   3. provider     the plugin assembles: shim binds a loopback port, the
*                   adapter builds, the catalog and quota route respond
*   4. quota        both consumption windows are readable
*
* NOTHING here sends an inference request, so it is safe to run repeatedly.
* Credentials are never printed: only counts, names and booleans.
*/
/**
* Which peer dependency a check needs, absent?
*
* Resolution goes through `import.meta.resolve` rather than `require.resolve`:
* pi-ai and the dsh-* packages are ESM-only with an `exports` map that carries
* no `require` condition, so `require.resolve` reports them missing even when
* they are installed and perfectly loadable.
*/
function missingPeer(name) {
	try {
		import.meta.resolve(name);
		return false;
	} catch {
		return true;
	}
}
/** Run every check. Never throws: a failed check is data, not a crash. */
async function runDoctor() {
	const checks = [];
	const profiles = listDoubaoProfiles();
	installAccountProvider();
	const credentials = loadDoubaoCredentials();
	if (!credentials.ok) checks.push({
		name: "credentials",
		status: "fail",
		detail: credentials.reason ?? "unavailable"
	});
	else {
		const present = REQUIRED_COOKIE_NAMES.filter((name) => credentials.pairs.get(name));
		const coreMissing = CORE_AUTH_COOKIE_NAMES.filter((name) => !credentials.pairs.get(name));
		checks.push({
			name: "credentials",
			status: coreMissing.length === 0 ? "ok" : "fail",
			detail: `${credentials.pairs.size} cookies in the sealed browser session; ${present.length}/${REQUIRED_COOKIE_NAMES.length} session cookies present`,
			data: {
				source: "browser (sealed session file)",
				profile: profiles.length > 0 ? describeProfileLocation() : "no Doubao app profile (not needed)",
				candidates: profiles.map((entry) => `${entry.dir} (via ${entry.source})`),
				cookieCount: credentials.pairs.size
			}
		});
	}
	if (!credentials.ok) checks.push({
		name: "identity",
		status: "skip",
		detail: "no credentials"
	});
	else {
		const fingerprint = readBrowserFingerprint();
		if (fingerprint === void 0) checks.push({
			name: "identity",
			status: "fail",
			detail: "还没有网页身份，直连会以桌面端身份发请求（容易触发 710022004）；运行 dsh-connect-doubao-doctor --fingerprint"
		});
		else if (/SamanthaDoubao/i.test(fingerprint.userAgent)) checks.push({
			name: "identity",
			status: "fail",
			detail: "记录的仍是桌面端身份（UA 带 SamanthaDoubao）；重新运行 dsh-connect-doubao-doctor --fingerprint"
		});
		else checks.push({
			name: "identity",
			status: "ok",
			detail: `网页身份已对齐；aid=${fingerprint.query.aid ?? "?"}，UA 无桌面端后缀`,
			data: {
				aid: fingerprint.query.aid ?? null,
				params: Object.keys(fingerprint.query).length
			}
		});
	}
	if (!credentials.ok) checks.push({
		name: "account",
		status: "skip",
		detail: "no credentials"
	});
	else {
		const account = await probeAccount(credentials);
		checks.push({
			name: "account",
			status: account.ok ? "ok" : "fail",
			detail: account.ok ? "Doubao accepted the session" : `session rejected: ${account.detail}`
		});
	}
	if (missingPeer("@earendil-works/pi-ai") || missingPeer("@deepseek-ai/dsh-llm-pi-ai") || missingPeer("@deepseek-ai/dsh-llm")) checks.push({
		name: "provider",
		status: "skip",
		detail: "peer dependencies (@earendil-works/pi-ai, @deepseek-ai/dsh-llm-pi-ai) are not resolvable here, so the adapter cannot be built in this process. That is expected when running this file OUTSIDE the Harness host (a plugin is not shipped its peer dependencies); inside the host the same check runs normally. Everything above and below this line still works."
	});
	else try {
		const shim = createDoubaoShim();
		try {
			const base = await shim.baseUrl();
			const { createDoubaoAdapter } = await import("./doubao-adapter-DVVXedpm.js").then((n) => n.n);
			const { adapter, invalidate } = createDoubaoAdapter({ shim });
			invalidate();
			const authed = { Authorization: `Bearer ${shim.token()}` };
			const health = await fetch(`${base}/healthz`, { headers: authed });
			const unauthorized = await fetch(`${base}/healthz`, { headers: { Authorization: "Bearer wrong-secret" } });
			const models = discoverDoubaoModels();
			checks.push({
				name: "provider",
				status: health.ok && unauthorized.status === 401 ? "ok" : "fail",
				detail: `shim bound ${base.replace(/:\d+$/, ":<port>")}; authed health=${health.status}; bad bearer=${unauthorized.status}; adapter constructed=${adapter !== void 0}`,
				data: {
					provider: DOUBAO_PROVIDER,
					displayName: DOUBAO_PROVIDER_DISPLAY_NAME,
					modelCount: models.length,
					modelIds: models.map((model) => model.id),
					catalogSize: DOUBAO_MODELS.length,
					quotaRoute: DOUBAO_QUOTA_PATH,
					bearerGuard: unauthorized.status === 401
				}
			});
		} finally {
			await shim.close();
		}
	} catch (error) {
		checks.push({
			name: "provider",
			status: "fail",
			detail: error.message
		});
	}
	if (!credentials.ok) checks.push({
		name: "quota",
		status: "skip",
		detail: "no credentials"
	});
	else {
		const quota = await fetchQuota({ force: true });
		const describeWindow = (window) => {
			if (window === void 0) return "not offered";
			return `${window.usedPercent}% used, ${quotaResetPhrase(window)}`;
		};
		const describeGrant = (window) => {
			if (window === void 0) return "none";
			return `${window.label ?? "bonus"} ${quotaAmounts(window)}, ${formatDuration(millisUntilReset(window))} to expiry`;
		};
		const monthly = findWindow(quota, "monthly");
		const grant = findWindow(quota, "incentive");
		const view = await doubaoQuotaView();
		checks.push({
			name: "quota",
			status: quota.error === void 0 ? "ok" : "fail",
			detail: quota.error ?? `${quota.plan ?? "unknown plan"}; monthly=${describeWindow(monthly)}; bonus=${describeGrant(grant)}`,
			data: {
				plan: quota.plan ?? null,
				exhausted: quota.exhausted,
				monthlyPercent: monthly?.usedPercent ?? null,
				grantPercent: grant?.usedPercent ?? null,
				grantUsedAmount: grant?.usedAmount ?? null,
				grantTotalAmount: grant?.totalAmount ?? null,
				viewHasNoSecrets: !JSON.stringify(view).match(/sessionid|sid_tt|msToken|odin_tt|ttwid|passport_csrf/i)
			}
		});
	}
	const cached = discoverAllCachedModels();
	let offered = liveModels();
	try {
		offered = await refreshDiscovery({ force: true });
	} catch {}
	const thirdParty = offered.filter((model) => !DOUBAO_MODELS.some((known) => known.id === model.id));
	const source = cached.length > 0 ? "client-cache" : thirdParty.length > 0 ? "http-discovery" : "static-fallback";
	checks.push({
		name: "models",
		status: offered.length > 0 ? "ok" : "fail",
		detail: cached.length > 0 ? `客户端缓存 ${cached.length} 个模型，开放 ${offered.length} 个（含第三方 ${thirdParty.length} 个）` : source === "http-discovery" ? `在线发现 ${offered.length} 个模型（含第三方 ${thirdParty.length} 个）` : `在线菜单不可用，回落到内置清单（${offered.length} 个）`,
		data: {
			source,
			cached: cached.map((entry) => `${entry.key}=${entry.name}${entry.taskOnly ? "[工作任务]" : ""}`),
			offered: offered.map((model) => `${model.id}=${model.name}`)
		}
	});
	const settings = readStoredSettings();
	const projectId = projectIdOf(settings);
	const projectName = projectNameOf(settings);
	if (projectId === void 0 && projectName === void 0) checks.push({
		name: "project",
		status: "skip",
		detail: "未配置项目：新会话不会进入「项目」（projectId / projectName / DSH_DOUBAO_PROJECT_ID / DSH_DOUBAO_PROJECT_NAME）"
	});
	else if (!credentials.ok) checks.push({
		name: "project",
		status: "skip",
		detail: "no credentials"
	});
	else try {
		const projects = await listProjects(credentials);
		const byId = projectId === void 0 ? void 0 : projects.find((project) => project.projectId === projectId);
		const byName = projectName === void 0 ? void 0 : projects.find((project) => project.name === projectName);
		const target = byId ?? byName;
		if (target !== void 0) checks.push({
			name: "project",
			status: "ok",
			detail: `新会话将建在「${target.name}」(${target.projectId})，当前 ${target.conversationCount} 个会话`,
			data: {
				configured: projectId ?? projectName,
				name: target.name,
				projectId: target.projectId,
				conversationCount: target.conversationCount
			}
		});
		else checks.push({
			name: "project",
			status: projectId === void 0 ? "skip" : "fail",
			detail: projectId === void 0 ? `项目「${String(projectName)}」还不存在：第一轮对话会新建，或先在豆包侧栏手动创建` : `项目 ${projectId} 不在账号的项目列表中`,
			data: {
				configured: projectId ?? projectName,
				projects: projects.length
			}
		});
	} catch (error) {
		checks.push({
			name: "project",
			status: "fail",
			detail: `项目接口不可用：${error.message}`
		});
	}
	return {
		ok: reportOk(checks),
		plugin: "dsh-connect-doubao-diy",
		checks
	};
}
/**
* Whether a report counts as a pass.
*
* A `skip` is NOT a failure, and that distinction is the point of having one:
* every skip in this file is caused by something already reported as a `fail`
* right above it (no credentials -> identity / account / quota skip), except the
* provider check, which skips when the peer dependencies cannot be resolved —
* the normal state OUTSIDE the Harness host. Treating skip as failure made
* `doctor` exit 1 and print "some checks did not pass" on a machine where every
* runnable check was green, which teaches the user to distrust the one command
* that is supposed to be trustworthy.
*/
function reportOk(checks) {
	return checks.every((check) => check.status !== "fail");
}
function renderText(report) {
	const mark = {
		ok: "[ ok ]",
		fail: "[FAIL]",
		skip: "[skip]"
	};
	const lines = [`dsh-connect-doubao-diy doctor`, ""];
	for (const check of report.checks) lines.push(`${mark[check.status]} ${check.name.padEnd(12)} ${check.detail}`);
	lines.push("");
	const skipped = report.checks.filter((check) => check.status === "skip").length;
	const skippedNote = skipped === 0 ? "" : ` (${String(skipped)} skipped — each says why)`;
	lines.push(report.ok ? `all checks passed${skippedNote}` : "some checks did not pass");
	return lines.join("\n");
}
/**
* `--verify` / `--resume` are the human half of the risk-control story.
*
* The plugin will not and cannot clear a slider CAPTCHA. What it CAN do is put
* the official page in front of the user (the same dedicated profile the relay
* drives, signed in) and, once that human has cleared the challenge, forget the
* local cooldown that was started by the failed turn.
*/
/** Where the relay switch lives; the module reads this same file per request. */
function relayConfigPath() {
	return join(homeDir(), ".dsh", "doubao-browser-relay.json");
}
/** Merge the switch into the existing config so a port/timeout survives. */
function writeRelayEnabled(enabled) {
	const path = relayConfigPath();
	let existing = {};
	try {
		existing = JSON.parse(readFileSync(path, "utf8"));
	} catch {}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify({
		...existing,
		enabled
	}, null, 2) + "\n", "utf8");
}
async function runCli() {
	const relayFlag = process.argv.indexOf("--relay");
	if (relayFlag !== -1) {
		const mode = process.argv[relayFlag + 1];
		if (mode !== "on" && mode !== "off") {
			process.stdout.write("用法：dsh-connect-doubao-doctor --relay on|off\n");
			process.exitCode = 2;
			return;
		}
		writeRelayEnabled(mode === "on");
		if (mode === "on" && !browserRelayAvailable()) {
			process.stdout.write(`已写入 ${relayConfigPath()}，但还没找到可用的浏览器配置。\n先运行 dsh-connect-doubao-doctor --verify 打开官方页面完成一次登录，之后对话才会走真实浏览器。
`);
			return;
		}
		process.stdout.write(mode === "on" ? "已开启：对话请求改由官方页面发出（任务模式与生图仍走插件自己的通道）。\n" : "已关闭：对话请求回到插件直连通道。\n");
		return;
	}
	if (process.argv.includes("--fingerprint")) {
		const captured = await captureBrowserFingerprint({ onProgress: (line) => process.stdout.write(line + "\n") });
		if (!captured.ok || captured.fingerprint === void 0) {
			process.stderr.write(`抓取失败：${captured.reason ?? "未知原因"}\n`);
			process.exitCode = 1;
			return;
		}
		const fingerprint = captured.fingerprint;
		const path = writeBrowserFingerprint(fingerprint);
		const query = fingerprint.query;
		process.stdout.write(`已写入 ${path}\nUA: ${fingerprint.userAgent}\nReferer: ${fingerprint.referer}\n身份: aid=${query.aid ?? "?"} device_platform=${query.device_platform ?? "?"} client_platform=${query.client_platform ?? "?"}（${String(Object.keys(query).length)} 个参数）\n重启宿主后，直连请求会改用这套身份。
`);
		return;
	}
	if (process.argv.includes("--verify")) {
		const url = await openOfficialChat();
		process.stdout.write(`已打开官方页面：${url}\n如果页面出现滑块/人机验证，请在这一个人工浏览器里完成它（插件不会绕过）。
验证完成后运行：dsh-connect-doubao-doctor --resume
`);
		return;
	}
	if (process.argv.includes("--resume")) {
		clearRiskCircuit();
		process.stdout.write("已解除插件本地的风控冷却；下一次请求会真正发往豆包。\n");
		return;
	}
	if (process.argv.includes("--restore-login")) {
		if (!hasQuarantinedBrowserCredentials()) {
			process.stderr.write("没有可恢复的登录态：上次被吊销的会话不在本机。请重新扫码登录。\n");
			process.exitCode = 1;
			return;
		}
		const restored = restoreBrowserCredentials();
		process.stdout.write(restored ? "已恢复上次被吊销的登录态。如果它其实真的过期了，下一次请求仍会要求重新登录。\n" : "恢复失败：无法把隔离文件移回原位。请重新扫码登录。\n");
		process.exitCode = restored ? 0 : 1;
		return;
	}
	const json = process.argv.includes("--json");
	const report = await runDoctor();
	process.stdout.write(json ? JSON.stringify(report, null, 2) + "\n" : renderText(report) + "\n");
	process.exitCode = report.ok ? 0 : 1;
}
if (process.argv[1] && /cli-doctor\.(js|ts|mjs)$/.test(process.argv[1])) {
	process.stdout.setDefaultEncoding("utf8");
	runCli().catch((error) => {
		process.stderr.write(`doctor crashed: ${error.message}\n`);
		process.exitCode = 2;
	});
}
//#endregion
export { DoubaoUpstreamError, classifyDoubaoFailure, reportOk, runDoctor };
