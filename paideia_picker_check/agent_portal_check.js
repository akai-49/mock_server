// Real-user check of the Agent portal "Documents" drawer (local dev sites only).
// Usage: node agent_portal_check.js   (after `agent_seed.py seed`; see README)
// Env: BASE_URL, BENCH_DIR, SITE, PICKER_USER_PASSWORD (required), AGENT_STATE_FILE (default ./agent_state.json),
//      PLAYWRIGHT_MODULE (default "playwright"), OUT_DIR (default ./out), PICKER_USER_DOMAIN (default example.com)
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BASE_URL = process.env.BASE_URL;
const PASSWORD = process.env.PICKER_USER_PASSWORD;
const STATE_FILE = path.resolve(process.env.AGENT_STATE_FILE || "./agent_state.json");
const OUT_DIR = process.env.OUT_DIR || "./out";
const BENCH_DIR = process.env.BENCH_DIR;
const SITE = process.env.SITE;
const DOMAIN = process.env.PICKER_USER_DOMAIN || "example.com";
const STAFF_USER = "picker.sales"; // an existing staff sign-in (see roles_check.js)
const UPLOAD_PDF = new URL("./agent_upload.pdf", import.meta.url).pathname;
const PANEL_TIMEOUT_MS = 30000;
const PHONE_WIDTH = 375;
const DRAWER_ANIMATION_MS = 600; // the drawer slides in; a shot taken earlier is half transparent
const API = "/api/method/paideia_crm.api.v1.application.agent_documents.";
const NOT_FOUND = "Record not found.";
const PASSPORT = "document_passport";
const CV = "document_cv";

// Print one result row and keep it for the summary. Params: name, pass (bool), detail (str). Returns void.
const results = [];
function ok(name, pass, detail = "") {
	results.push(pass);
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

// A valid PDF whose bytes differ per tag: the seeded PDF plus a comment after the end marker.
// Params: tag (str). Returns: Buffer. Side effects: none.
const pdfBytes = (tag) => Buffer.concat([fs.readFileSync(UPLOAD_PDF), Buffer.from(`\n%agent-check-${tag}\n`)]);

// Ask agent_seed.py for what staff would see. Params: none. Returns: parsed JSON. Side effects: runs python.
function staffView() {
	const out = execFileSync(path.join(BENCH_DIR, "env/bin/python"), [new URL("./agent_seed.py", import.meta.url).pathname, "show"], {
		env: { ...process.env, SITE, BENCH_DIR, AGENT_STATE_FILE: STATE_FILE },
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	return JSON.parse(out.trim().split("\n").pop());
}

// Sign in and open the Agent portal. Params: browser, email (str), viewport ({width,height}).
// Returns: { ctx, page }. Side effects: opens a browser context.
async function signIn(browser, email, viewport = { width: 1440, height: 900 }) {
	const ctx = await browser.newContext({ viewport });
	const login = await ctx.request.post(`${BASE_URL}/api/method/login`, { form: { usr: email, pwd: PASSWORD } });
	ok(`${email}: login`, login.ok(), `HTTP ${login.status()}`);
	const page = await ctx.newPage();
	await page.goto(`${BASE_URL}/msuite/sales/portal`);
	return { ctx, page };
}

// Call a documents API from inside the page (session cookie + CSRF token).
// Params: page, method (str), verb ("GET"|"POST"), params (object), file ({name, bytes}|null).
// Returns: { status, data, message }. Side effects: one HTTP request.
function callApi(page, method, verb, params, file = null) {
	return page.evaluate(
		async ([api, m, v, p, f]) => {
			const form = new FormData();
			Object.entries(p).forEach(([k, val]) => form.append(k, val));
			if (f) form.append("file", new Blob([new Uint8Array(f.bytes)], { type: "application/pdf" }), f.name);
			const qs = new URLSearchParams(p).toString();
			const res = await fetch(v === "GET" ? `${api}${m}?${qs}` : `${api}${m}`, {
				method: v,
				credentials: "same-origin",
				headers: { Accept: "application/json", "X-Frappe-CSRF-Token": window.csrf_token || "" },
				body: v === "POST" ? form : undefined,
			});
			const json = await res.json().catch(() => ({}));
			const text = JSON.stringify(json);
			return { status: res.status, data: json.data, message: json.message, text };
		},
		[API, method, verb, params, file ? { name: file.name, bytes: [...file.bytes] } : null]
	);
}

// Run every check once. Params: browser, state (seeded ids). Returns void.
async function run(browser, state) {
	const agentA = state.users.a;
	const agentB = state.users.b;
	const { ctx: ctxA, page } = await signIn(browser, agentA);
	await page.getByText("Your students", { exact: true }).waitFor({ timeout: PANEL_TIMEOUT_MS });
	const rows = page.locator('[data-test="student-row"]');
	await rows.first().waitFor({ timeout: PANEL_TIMEOUT_MS });
	const names = await rows.allInnerTexts();
	ok("A sees own students", names.some((n) => n.includes("AgentStudentOne")) && names.some((n) => n.includes("AgentStudentTwo")), `rows=${names.length}`);
	ok("A does not see agent B's student", !names.some((n) => n.includes("OtherAgentStudent")));

	// Open the drawer for the student with an application form.
	await rows.filter({ hasText: "AgentStudentOne" }).click();
	const drawer = page.locator('[data-test="documents-drawer"]');
	await drawer.waitFor({ timeout: PANEL_TIMEOUT_MS });
	await drawer.locator('[data-test="doc-row"]').first().waitFor({ timeout: PANEL_TIMEOUT_MS });
	await page.waitForTimeout(DRAWER_ANIMATION_MS);
	ok("drawer lists the 5 checklist documents", (await drawer.locator('[data-test="doc-row"]').count()) === 5);
	ok("no document is uploaded yet", (await drawer.getByText("Not uploaded").count()) === 5);

	// Focus and keyboard: focus moves into the drawer on open and Tab never leaves it.
	const insidePanel = () => page.evaluate(() => Boolean(document.activeElement && document.activeElement.closest(".dr-panel")));
	ok("focus moved into the drawer on open", await insidePanel());
	let stayed = true;
	for (let i = 0; i < 20; i += 1) {
		await page.keyboard.press("Tab");
		stayed = stayed && (await insidePanel());
	}
	ok("Tab stays inside the drawer (20 presses)", stayed);
	await page.keyboard.press("Shift+Tab");
	ok("Shift+Tab stays inside the drawer", await insidePanel());

	// The server's limits reach the file input, and a bad file is stopped before any request.
	const accept = await drawer.locator(`[data-test="doc-input-${CV}"]`).getAttribute("accept");
	ok("the file input accepts the server's file types", Boolean(accept) && accept.includes(".pdf"), `accept=${accept}`);
	let uploadRequests = 0;
	page.on("request", (req) => { if (req.url().includes("upload_student_document")) uploadRequests += 1; });
	await drawer.locator(`[data-test="doc-input-${CV}"]`).setInputFiles({ name: "notes.exe", mimeType: "application/octet-stream", buffer: Buffer.from("MZ") });
	await drawer.locator('[data-test="doc-upload-error"]').waitFor({ timeout: PANEL_TIMEOUT_MS });
	ok("a wrong file type is stopped in the drawer", (await drawer.locator('[data-test="doc-upload-error"]').innerText()).includes("file types") && uploadRequests === 0);
	const listed = await callApi(page, "get_student_documents", "GET", { lead: state.leads.a });
	const maxBytes = listed.data && listed.data.upload_limits ? listed.data.upload_limits.max_bytes : 0;
	ok("the API sends the upload limits", maxBytes > 0 && Array.isArray(listed.data.upload_limits.extensions), `max_bytes=${maxBytes}`);
	await drawer.locator(`[data-test="doc-input-${CV}"]`).setInputFiles({ name: "big.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(maxBytes + 1, 0x20) });
	await drawer.getByText("too large").waitFor({ timeout: PANEL_TIMEOUT_MS });
	ok("a file one byte over the limit is stopped in the drawer", uploadRequests === 0, `requests=${uploadRequests}`);
	await page.screenshot({ path: path.join(OUT_DIR, "agent_drawer_empty.png") });

	// Upload a passport from the computer.
	const first = pdfBytes("first");
	await drawer.locator(`[data-test="doc-input-${PASSPORT}"]`).setInputFiles({ name: "agent-passport.pdf", mimeType: "application/pdf", buffer: first });
	const passportRow = drawer.locator('[data-test="doc-row"]', { hasText: "Passport" });
	await passportRow.getByText("Uploaded", { exact: true }).waitFor({ timeout: PANEL_TIMEOUT_MS });
	ok("passport shows as Uploaded in the drawer", true);
	await page.screenshot({ path: path.join(OUT_DIR, "agent_drawer_uploaded.png") });

	let view = staffView();
	ok("staff side: the passport is on the application form (private file)", typeof view.documents[PASSPORT] === "string" && view.documents[PASSPORT].startsWith("/private/files/"), String(view.documents[PASSPORT]));
	ok("staff side: the file is owned by agent A and private", view.files.length >= 2 && view.files.every((f) => f.owner === agentA && f.is_private === 1), `files=${view.files.length}`);
	ok("staff side: a Comment says which agent uploaded it", view.comments.some((c) => c.includes("Portal Check Agent A")), `comments=${view.comments.length}`);
	ok("agent B's student is untouched", Object.values(view.other_student_documents).every((v) => v === null));

	// Replace it, then put the very same bytes in a second slot.
	await drawer.locator(`[data-test="doc-input-${PASSPORT}"]`).setInputFiles({ name: "agent-passport-2.pdf", mimeType: "application/pdf", buffer: pdfBytes("second") });
	await passportRow.getByText("agent-passport-2.pdf").waitFor({ timeout: PANEL_TIMEOUT_MS }).catch(() => {});
	const replaced = staffView().documents[PASSPORT];
	ok("replacing a document stores the new file", replaced && replaced !== view.documents[PASSPORT], String(replaced));
	const same = await callApi(page, "upload_student_document", "POST", { fieldname: CV, lead: state.leads.a }, { name: "same-bytes.pdf", bytes: pdfBytes("second") });
	ok("the same bytes in another slot work for the same agent", same.status === 200, `status=${same.status}`);

	// Agent A must not reach agent B's student, and must not learn that it exists.
	const peek = await callApi(page, "get_student_documents", "GET", { lead: state.leads.b });
	ok("A cannot list B's student documents", peek.status >= 400 && peek.text.includes(NOT_FOUND), `status=${peek.status}`);
	const missing = await callApi(page, "get_student_documents", "GET", { lead: "CRM-LEAD-0000-00000" });
	ok("a missing record gives the identical error", missing.status === peek.status && missing.text.includes(NOT_FOUND), `status=${missing.status}`);
	const poke = await callApi(page, "upload_student_document", "POST", { fieldname: PASSPORT, lead: state.leads.b }, { name: "x.pdf", bytes: pdfBytes("poke") });
	ok("A cannot upload to B's student", poke.status >= 400 && poke.text.includes(NOT_FOUND), `status=${poke.status}`);
	ok("B's student still has no documents", Object.values(staffView().other_student_documents).every((v) => v === null));
	const badType = await callApi(page, "upload_student_document", "POST", { fieldname: CV, lead: state.leads.a }, { name: "notes.exe", bytes: Buffer.from("MZ not a document") });
	ok("a wrong file type is refused like the staff upload", badType.status >= 400, `status=${badType.status}`);

	// Keyboard: Esc closes the drawer and focus goes back to the row.
	await page.keyboard.press("Escape");
	await drawer.waitFor({ state: "hidden", timeout: PANEL_TIMEOUT_MS }).catch(() => {});
	ok("Esc closes the drawer", (await drawer.count()) === 0 || !(await drawer.isVisible()));
	ok("focus returns to the student row", await rows.filter({ hasText: "AgentStudentOne" }).evaluate((el) => el === document.activeElement));

	// A student with no application form.
	await rows.filter({ hasText: "AgentStudentTwo" }).click();
	await page.locator('[data-test="no-application"]').waitFor({ timeout: PANEL_TIMEOUT_MS });
	ok("student without an application form shows the empty state", true);
	await page.screenshot({ path: path.join(OUT_DIR, "agent_drawer_no_application.png") });
	const noForm = await callApi(page, "upload_student_document", "POST", { fieldname: PASSPORT, lead: state.leads.a_no_form }, { name: "p.pdf", bytes: pdfBytes("noform") });
	ok("the API refuses an upload when there is no form", noForm.status >= 400, `status=${noForm.status}`);
	await page.keyboard.press("Escape");

	// Agent B uploads the very same bytes agent A stored: no 403, and neither sees the other's file.
	const { ctx: ctxB, page: pageB } = await signIn(browser, agentB);
	await pageB.getByText("Your students", { exact: true }).waitFor({ timeout: PANEL_TIMEOUT_MS });
	const shared = await callApi(pageB, "upload_student_document", "POST", { fieldname: PASSPORT, lead: state.leads.b }, { name: "b.pdf", bytes: pdfBytes("second") });
	ok("B uploads bytes that A already stored (no permission error)", shared.status === 200, `status=${shared.status} ${String(shared.message || "").slice(0, 60)}`);
	ok("B sees their own file name, not A's, for the shared bytes", shared.data && shared.data.file_name === "b.pdf", `file_name=${shared.data && shared.data.file_name}`);
	const cross = await callApi(pageB, "get_student_documents", "GET", { lead: state.leads.a });
	ok("B cannot list A's student documents", cross.status >= 400 && cross.text.includes(NOT_FOUND), `status=${cross.status}`);
	await ctxB.close();

	// Phone width.
	await page.setViewportSize({ width: PHONE_WIDTH, height: 800 });
	await page.reload();
	await rows.first().waitFor({ timeout: PANEL_TIMEOUT_MS });
	await rows.filter({ hasText: "AgentStudentOne" }).click();
	await drawer.locator('[data-test="doc-row"]').first().waitFor({ timeout: PANEL_TIMEOUT_MS });
	await page.waitForTimeout(DRAWER_ANIMATION_MS);
	await page.screenshot({ path: path.join(OUT_DIR, "agent_drawer_375.png") });
	ok("375px: no sideways scrolling", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
	await ctxA.close();

	// Staff and Guest use the editor APIs, not these.
	const { ctx: ctxS, page: pageS } = await signIn(browser, `${STAFF_USER}@${DOMAIN}`);
	await pageS.waitForLoadState("domcontentloaded");
	const staff = await callApi(pageS, "get_student_documents", "GET", { lead: state.leads.a });
	ok("a staff sign-in is refused by the agent API", staff.status >= 400 && staff.text.includes(NOT_FOUND), `status=${staff.status}`);
	await ctxS.close();
	const guest = await browser.newContext();
	const guestRes = await guest.request.get(`${BASE_URL}${API}get_student_documents?lead=${state.leads.a}`);
	ok("a Guest is refused", guestRes.status() >= 400, `status=${guestRes.status()}`);
	await guest.close();
}

// Entry point: validate env, load the seed state, run the checks, print the total. Exit 0 only if all pass.
async function main() {
	const missing = ["BASE_URL", "PICKER_USER_PASSWORD", "BENCH_DIR", "SITE"].filter((k) => !process.env[k]);
	if (missing.length || !fs.existsSync(STATE_FILE) || !fs.existsSync(UPLOAD_PDF)) {
		console.error(`Usage: node agent_portal_check.js (after agent_seed.py seed); missing env: ${missing.join(", ") || "none"}`);
		process.exit(2);
	}
	fs.mkdirSync(OUT_DIR, { recursive: true });
	const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
	const require = createRequire(import.meta.url);
	const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	try {
		await run(browser, state);
	} catch (err) {
		ok("script error", false, String(err.message).split("\n")[0]);
	}
	await browser.close();
	console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
	process.exit(results.every(Boolean) ? 0 : 1);
}

main();
