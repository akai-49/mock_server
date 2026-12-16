// Per-user check of the Application Details tab and the media picker (local dev sites only).
// Usage: node roles_check.js <leadName>   (needs seed.py seed and the picker.* users, see README)
// Env: BASE_URL, BENCH_DIR, SITE, PICKER_USER_PASSWORD (required), STATE_FILE (default ./seed_state.json),
//      PLAYWRIGHT_MODULE (default "playwright"), OUT_DIR (default ./out), PICKER_USER_DOMAIN (default example.com)
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BASE_URL = process.env.BASE_URL;
const PASSWORD = process.env.PICKER_USER_PASSWORD;
// Absolute, because seed.py changes directory before it opens the file.
const STATE_FILE = path.resolve(process.env.STATE_FILE || "./seed_state.json");
const OUT_DIR = process.env.OUT_DIR || "./out";
const DOMAIN = process.env.PICKER_USER_DOMAIN || "example.com";
const PANEL_TIMEOUT_MS = 30000;
const TOUR_WAIT_MS = 6000;
const BENCH_DIR = process.env.BENCH_DIR;
const SITE = process.env.SITE;
const API = "/api/method/paideia_crm.api.v1.application.application.";
// user -> what must be true. editor: sees Edit and Upload. media: chat list is not empty.
// portal: a Sales Agent account is sent to the external Agent portal, which has no Application Details tab.
// Chat visibility follows msuite_inbox roles (Inbox Agent, MSuite Admin...), not the editor roles.
const NO_INBOX_ACCESS = "no_inbox_access";
const BLOCKED_TEXT = "Your account cannot open chats";
const USERS = [
	{ name: "picker.admin", editor: true, media: true },
	{ name: "picker.paideiaadmin", editor: true, media: true },
	{ name: "picker.sales", editor: true, media: true },
	{ name: "picker.marketing", editor: true, media: false },
	{ name: "picker.support", editor: true, media: true },
	{ name: "picker.manager", editor: true, media: false },
	{ name: "picker.agentcrm", portal: true, editor: true, media: false },
	{ name: "picker.inboxagent", editor: true, media: true },
	{ name: "picker.agent", portal: true, editor: false, media: false },
	{ name: "picker.sysmanager", editor: false, media: true },
];

// Print one result row and keep it for the summary. Params: name, pass (bool), detail (str). Returns void.
const results = [];
function ok(name, pass, detail = "") {
	results.push(pass);
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

// Run one user through login, API checks and the UI. Params: browser, user spec, lead, state. Returns void.
async function checkUser(browser, spec, lead, state) {
	const email = `${spec.name}@${DOMAIN}`;
	const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const login = await ctx.request.post(`${BASE_URL}/api/method/login`, { form: { usr: email, pwd: PASSWORD } });
	ok(`${spec.name}: login`, login.ok(), `HTTP ${login.status()}`);
	if (!login.ok()) return ctx.close();

	// CRM shows a non-admin only the leads they own, so make this user the owner first.
	execFileSync(path.join(BENCH_DIR, "env/bin/python"), [new URL("./seed.py", import.meta.url).pathname, "own", email], {
		env: { ...process.env, SITE, BENCH_DIR, STATE_FILE },
		stdio: "pipe",
	});
	const page = await ctx.newPage();
	await page.addLocatorHandler(page.locator(".tour-scrim"), async () => {
		const skip = page.locator(".tour-skip");
		if (await skip.count()) await skip.first().dispatchEvent("click");
		else await page.keyboard.press("Escape");
	});
	await page.goto(`${BASE_URL}/msuite/crm/leads/${lead}`);
	await page.locator(".tour-scrim").first().waitFor({ timeout: TOUR_WAIT_MS }).catch(() => {});
	if (await page.locator(".tour-skip").count()) await page.locator(".tour-skip").first().dispatchEvent("click");

	if (spec.portal) {
		await page.getByText("Agent portal").first().waitFor({ timeout: PANEL_TIMEOUT_MS });
		ok(`${spec.name}: sent to the Agent portal (no Application Details tab)`, (await page.getByText("Application Details", { exact: true }).count()) === 0);
		const res = await page.request.get(`${BASE_URL}${API}list_application_media?lead=${lead}&scope=lead`);
		ok(`${spec.name}: list API ${spec.editor ? "allowed, empty (no inbox role)" : "refused"}`, spec.editor ? res.status() === 200 : res.status() === 403, `status=${res.status()}`);
		return ctx.close();
	}
	await page.getByText("Application Details", { exact: true }).first().click({ timeout: PANEL_TIMEOUT_MS });
	await page.locator(".paideia-title").first().waitFor({ timeout: PANEL_TIMEOUT_MS });
	await page.locator(".paideia-app").first().waitFor({ timeout: PANEL_TIMEOUT_MS });
	const edit = await page.getByRole("button", { name: "Edit", exact: true }).count();
	const uploads = await page.locator(".paideia-doc").getByRole("button", { name: /^(Upload|Replace)$/ }).count();
	ok(`${spec.name}: Edit button ${spec.editor ? "shown" : "hidden"}`, (edit > 0) === spec.editor, `edit=${edit}`);
	ok(`${spec.name}: Upload buttons ${spec.editor ? "shown" : "hidden"}`, (uploads > 0) === spec.editor, `uploads=${uploads}`);
	await page.screenshot({ path: path.join(OUT_DIR, `roles_${spec.name}.png`) });

	// API checks from inside the page (session cookie + CSRF token).
	const call = (method, verb, params) =>
		page.evaluate(
			async ([api, m, v, p]) => {
				const qs = new URLSearchParams(p).toString();
				const res = await fetch(v === "GET" ? `${api}${m}?${qs}` : `${api}${m}`, {
					method: v,
					credentials: "same-origin",
					headers: { Accept: "application/json", "X-Frappe-CSRF-Token": window.csrf_token || "", ...(v === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
					body: v === "POST" ? qs : undefined,
				});
				const json = await res.json().catch(() => ({}));
				return { status: res.status, data: json.data, message: json.message };
			},
			[API, method, verb, params]
		);
	const list = await call("list_application_media", "GET", { lead, scope: "lead" });
	const items = list.data && Array.isArray(list.data.items) ? list.data.items : null;
	const count = items ? items.length : -1;
	if (spec.editor) {
		ok(`${spec.name}: list API ${spec.media ? "returns the lead's chat files" : "returns an empty list (no inbox role)"}`, list.status === 200 && (spec.media ? count === 2 : count === 0), `status=${list.status} count=${count}`);
		// A user without inbox access must be told why; one with access never sees a block reason.
		const reason = list.data ? list.data.blocked_reason : null;
		ok(`${spec.name}: blocked_reason is ${spec.media ? "empty" : NO_INBOX_ACCESS}`, reason === (spec.media ? "" : NO_INBOX_ACCESS), `reason=${reason}`);
	} else {
		ok(`${spec.name}: list API refused (no editor role)`, list.status === 403, `status=${list.status}`);
	}
	const attach = await call("attach_application_media", "POST", { lead, fieldname: "document_english", attachment: state.attachments[0], scope: "lead" });
	const attachOk = spec.editor && spec.media ? attach.status === 200 : attach.status >= 400;
	ok(`${spec.name}: attach ${spec.editor && spec.media ? "succeeds" : "is refused"}`, attachOk, `status=${attach.status} ${typeof attach.message === "string" ? attach.message.slice(0, 60) : ""}`);
	// Another customer's file must never be attachable, by anyone.
	const other = await call("attach_application_media", "POST", { lead, fieldname: "document_cv", attachment: state.attachments[2], scope: "lead" });
	ok(`${spec.name}: other customer's chat file refused in lead scope`, other.status >= 400, `status=${other.status}`);
	if (spec.editor) await checkPickerMessage(page, spec);
	await ctx.close();
}

// Open the picker and check what "Choose Existing" says. A user without inbox access sees the reason and a
// "Use Upload New" button; everyone else sees chat cards. Params: page, user spec. Returns void.
async function checkPickerMessage(page, spec) {
	await page.reload();
	await page.getByText("Application Details", { exact: true }).first().click({ timeout: PANEL_TIMEOUT_MS });
	await page.locator(".paideia-app").first().waitFor({ timeout: PANEL_TIMEOUT_MS });
	await page.locator(".paideia-doc").getByRole("button", { name: /^(Upload|Replace)$/ }).first().click();
	const dialog = page.locator(".paideia-mp-modal");
	await dialog.waitFor();
	await dialog.locator(spec.media ? ".paideia-mp-card" : ".paideia-mp-empty-msg").first().waitFor({ timeout: PANEL_TIMEOUT_MS });
	const message = await dialog.locator(".paideia-mp-empty-msg").count();
	const button = await dialog.getByRole("button", { name: "Use Upload New" }).count();
	const searchHidden = await dialog.locator(".paideia-mp-search-bar.paideia-mp-hidden").count();
	if (spec.media) {
		ok(`${spec.name}: picker shows chat files, no access message`, message === 0 && button === 0 && searchHidden === 0, `msg=${message} btn=${button}`);
	} else {
		const text = message ? await dialog.locator(".paideia-mp-empty-msg").first().innerText() : "";
		ok(`${spec.name}: picker explains why chats are empty`, text.startsWith(BLOCKED_TEXT) && button === 1 && searchHidden === 1, `btn=${button} hiddenSearch=${searchHidden}`);
		ok(`${spec.name}: focus moved to "Use Upload New" when the search box was hidden`, await page.evaluate(() => document.activeElement?.textContent?.trim() === "Use Upload New"));
		await page.screenshot({ path: path.join(OUT_DIR, `roles_${spec.name}_blocked.png`) });
		await dialog.getByRole("button", { name: "Use Upload New" }).click();
		ok(`${spec.name}: "Use Upload New" opens the upload tab`, await dialog.locator(`#paideia-mp-tab-upload[aria-selected="true"]`).count() === 1);
	}
	await page.keyboard.press("Escape");
}

// Entry point: validate env, load the seed state, check every user, print the total. Exit 0 only if all pass.
async function main() {
	const lead = process.argv[2];
	const missing = ["BASE_URL", "PICKER_USER_PASSWORD", "BENCH_DIR", "SITE"].filter((k) => !process.env[k]);
	if (!lead || missing.length) {
		console.error(`Usage: node roles_check.js <lead>; missing env: ${missing.join(", ") || "none"}`);
		process.exit(2);
	}
	fs.mkdirSync(OUT_DIR, { recursive: true });
	const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
	const require = createRequire(import.meta.url);
	const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	for (const spec of USERS) {
		try {
			await checkUser(browser, spec, lead, state);
		} catch (err) {
			ok(`${spec.name}: script error`, false, String(err.message).split("\n")[0]);
		}
	}
	await browser.close();
	console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
	process.exit(results.every(Boolean) ? 0 : 1);
}

main();
