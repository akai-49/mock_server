// End-to-end 28-step Playwright regression flow for the Paideia application media picker.
// Usage: node flow_check.js <leadName>

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const DEFAULT_PLAYWRIGHT_MODULE = "playwright";
const DEFAULT_OUT_DIR = path.join(__dirname, "out");
const UPLOAD_PDF_PATH = path.join(__dirname, "upload_new.pdf");

const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
const MOBILE_VIEWPORT = { width: 375, height: 800 };
const PANEL_TIMEOUT_MS = 30000;
const TOUR_WAIT_MS = 6000; // how long to wait for msuite's first-run tour to show before the checks start
const ANIMATION_SETTLE_MS = 400;
const EXPECTED_DOC_ROWS = 5;
const LEAD_FILE_COUNT = 2;
const MINE_MIN_FILE_COUNT = 3;
const TAB_TRAP_PRESSES = 25;
const MAX_REPORTED_ERRORS = 3;

const LEAD_PDF_NAME = "passport-scan.pdf";
const LEAD_PNG_NAME = "offer letter.png";
const OTHER_PDF_NAME = "other-customer-cv.pdf";
const EMPTY_SEARCH_QUERY = "zzz";
const MATCH_SEARCH_QUERY = "passport";
const BAD_UPLOAD_FILENAME = "evil.exe";
const BAD_UPLOAD_MIME = "application/pdf";
const BAD_UPLOAD_CONTENT = "MZ";

/**
 * Load and validate CLI arguments and environment configuration.
 *
 * @returns {{ lead: string, baseUrl: string, user: string, password: string, playwrightModule: string, outDir: string }} Config object.
 * @sideEffects Exits process with code 1 on missing arguments or required env vars.
 */
function loadConfig() {
	const lead = (process.argv[2] || "").trim();
	const baseUrl = (process.env.BASE_URL || "").trim().replace(/\/+$/, "");
	const user = (process.env.FRAPPE_USER || "").trim();
	const password = process.env.FRAPPE_PASSWORD || "";
	const playwrightModule = (process.env.PLAYWRIGHT_MODULE || "").trim() || DEFAULT_PLAYWRIGHT_MODULE;
	const outDir = path.resolve((process.env.OUT_DIR || "").trim() || DEFAULT_OUT_DIR);

	const missing = [];
	if (!baseUrl) missing.push("BASE_URL");
	if (!user) missing.push("FRAPPE_USER");
	if (!password) missing.push("FRAPPE_PASSWORD");

	if (!lead || missing.length > 0) {
		if (!lead) console.error("Usage: node flow_check.js <leadName>");
		if (missing.length > 0) {
			console.error(`Error: missing required environment variable(s): ${missing.join(", ")}`);
		}
		process.exit(1);
	}

	return { lead, baseUrl, user, password, playwrightModule, outDir };
}

/**
 * Wait until at least `minCount` media asset cards are rendered and no shimmer placeholders remain.
 *
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {number} minCount - Minimum number of non-shimmer asset names expected.
 * @returns {Promise<void>}
 * @sideEffects Polls browser DOM until condition is satisfied.
 */
async function waitForLoadedCards(page, minCount) {
	await page.waitForFunction(
		(expected) =>
			document.querySelectorAll(".paideia-mp-asset-name").length >= expected &&
			!document.querySelector(".paideia-mp-card--shimmer"),
		minCount
	);
}

/**
 * Read and alphabetically sort all rendered media asset names inside the picker.
 *
 * @param {import("playwright").Page} page - Playwright page instance.
 * @returns {Promise<string[]>} Sorted list of asset names.
 * @sideEffects None.
 */
async function readSortedAssetNames(page) {
	const list = await page.locator(".paideia-mp-asset-name").allInnerTexts();
	return list.sort();
}

/**
 * Execute all 28 media picker functional checks and print PASS/FAIL summary.
 *
 * @returns {Promise<void>}
 * @sideEffects Writes screenshots to config.outDir, attaches/uploads on the seeded lead, exits 0 or 1.
 */
async function main() {
	const config = loadConfig();
	fs.mkdirSync(config.outDir, { recursive: true });

	const { chromium } = require(config.playwrightModule);
	const results = [];
	/**
	 * Record one check outcome and log it to stdout.
	 *
	 * @param {string} name - Human-readable check name.
	 * @param {boolean} pass - Whether the assertion passed.
	 * @param {string} [detail] - Optional diagnostic detail.
	 * @returns {void}
	 * @sideEffects Appends to results array and prints to stdout.
	 */
	const ok = (name, pass, detail = "") => {
		results.push({ name, pass, detail });
		console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${detail}`);
	};

	const browser = await chromium.launch({ channel: "chrome", headless: true });
	const ctx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
	try {
		const login = await ctx.request.post(`${config.baseUrl}/api/method/login`, {
			form: { usr: config.user, pwd: config.password },
		});
		ok("login", login.ok());

		const page = await ctx.newPage();
		const errors = [];
		page.on("pageerror", (err) => errors.push(String(err)));
		page.on("console", (msg) => {
			if (msg.type() === "error") errors.push(msg.text());
		});

		// msuite shows a first-run product tour in a fresh profile.
		// The tour can appear at any moment, even while the picker is open (where Esc would close the
		// picker instead). Click its own Skip button with a DOM click, which no overlay can intercept.
		await page.addLocatorHandler(page.locator(".tour-scrim"), async () => {
			const skip = page.locator(".tour-skip");
			if (await skip.count()) await skip.first().dispatchEvent("click");
			else await page.keyboard.press("Escape");
		});

		await page.goto(`${config.baseUrl}/msuite/crm/leads/${config.lead}`);
		// Show-then-skip the first-run tour now, so it cannot appear (and take focus) in the middle of a check.
		await page.locator(".tour-scrim").first().waitFor({ timeout: TOUR_WAIT_MS }).catch(() => {});
		if (await page.locator(".tour-skip").count()) await page.locator(".tour-skip").first().dispatchEvent("click");
		await page.getByText("Application Details", { exact: true }).first().click({ timeout: PANEL_TIMEOUT_MS });
		await page.locator(".paideia-doc").first().waitFor({ timeout: PANEL_TIMEOUT_MS });
		ok("panel shows 5 document rows", (await page.locator(".paideia-doc").count()) === EXPECTED_DOC_ROWS);
		await page.screenshot({ path: path.join(config.outDir, "pc_1_panel.png") });

		// Open the picker from the first Upload button.
		await page.locator(".paideia-doc").first().getByRole("button", { name: "Upload" }).click();
		const dialog = page.locator(".paideia-mp-modal");
		await dialog.waitFor();
		ok("dialog opens (not the OS file dialog)", await dialog.isVisible());
		ok(
			"title is Select Media Asset",
			(await page.locator(".paideia-mp-title").innerText()) === "Select Media Asset"
		);
		ok(
			"aria dialog attrs",
			(await dialog.getAttribute("role")) === "dialog" &&
				(await dialog.getAttribute("aria-modal")) === "true"
		);
		const tabs = await page.locator(".paideia-mp-tab").allInnerTexts();
		ok(
			"tabs Choose Existing / Upload New",
			tabs.map((t) => t.trim()).join("|") === "Choose Existing|Upload New",
			tabs.join("|")
		);

		await waitForLoadedCards(page, LEAD_FILE_COUNT);
		await page.waitForTimeout(ANIMATION_SETTLE_MS);
		const leadNames = await readSortedAssetNames(page);
		ok(
			"lead scope lists only this lead's 2 files",
			leadNames.join("|") === `${LEAD_PNG_NAME}|${LEAD_PDF_NAME}`,
			leadNames.join("|")
		);
		const confirm = page.getByRole("button", { name: "Select Asset" });
		ok("Select Asset disabled before a pick", await confirm.isDisabled());
		await page.screenshot({ path: path.join(config.outDir, "pc_2_dialog_lead.png") });

		// Toggle to My recent.
		await page.getByRole("button", { name: "My recent" }).click();
		await waitForLoadedCards(page, MINE_MIN_FILE_COUNT);
		const mine = await readSortedAssetNames(page);
		ok(
			"My recent lists assigned chats (incl. other customer's)",
			mine.includes(OTHER_PDF_NAME) && mine.includes(LEAD_PDF_NAME),
			mine.join("|")
		);
		ok(
			"My recent shows the contact name",
			(await page.locator(".paideia-mp-asset-contact").allInnerTexts()).some((t) =>
				/Someone Else/.test(t)
			)
		);
		await page.screenshot({ path: path.join(config.outDir, "pc_3_dialog_mine.png") });
		await page.getByRole("button", { name: "This lead's chats" }).click();
		await page.waitForFunction(
			(expected) =>
				document.querySelectorAll(".paideia-mp-asset-name").length === expected &&
				!document.querySelector(".paideia-mp-card--shimmer"),
			LEAD_FILE_COUNT
		);

		// Search.
		await page.locator(".paideia-mp-search-input").fill(MATCH_SEARCH_QUERY);
		await page.waitForFunction(
			() =>
				document.querySelectorAll(".paideia-mp-asset-name").length === 1 &&
				!document.querySelector(".paideia-mp-card--shimmer")
		);
		ok("search narrows to passport-scan.pdf", (await readSortedAssetNames(page)).join("|") === LEAD_PDF_NAME);
		await page.locator(".paideia-mp-search-input").fill(EMPTY_SEARCH_QUERY);
		await page.locator(".paideia-mp-empty").waitFor();
		ok("empty state text", /No files found in chats/.test(await page.locator(".paideia-mp-empty").innerText()));
		await page.screenshot({ path: path.join(config.outDir, "pc_4_empty.png") });
		await page.locator(".paideia-mp-search-input").fill("");
		await page.waitForFunction(
			(expected) =>
				document.querySelectorAll(".paideia-mp-asset-name").length === expected &&
				!document.querySelector(".paideia-mp-card--shimmer"),
			LEAD_FILE_COUNT
		);

		// Select + confirm.
		await page.locator(".paideia-mp-card", { hasText: LEAD_PDF_NAME }).click();
		ok("Select Asset enabled after a pick", await confirm.isEnabled());
		ok("selected card marked", (await page.locator(".paideia-mp-card.is-selected").count()) === 1);
		await page.screenshot({ path: path.join(config.outDir, "pc_5_selected.png") });
		await confirm.click();
		await dialog.waitFor({ state: "detached" });
		await page.locator(".paideia-doc").first().getByRole("link", { name: "View" }).waitFor();
		ok("document attached: View link appears, dialog closed", true);
		await page.screenshot({ path: path.join(config.outDir, "pc_6_attached.png") });

		// Replace -> Upload New.
		const row = page.locator(".paideia-doc").first();
		ok("button now says Replace", (await row.getByRole("button", { name: "Replace" }).count()) === 1);
		await row.getByRole("button", { name: "Replace" }).click();
		await dialog.waitFor();
		await page.locator(".paideia-mp-tab", { hasText: "Upload New" }).click();
		ok("Upload New: Select Asset disabled until a file is chosen", await confirm.isDisabled());
		await page.screenshot({ path: path.join(config.outDir, "pc_7_upload_tab.png") });
		await page.locator(".paideia-mp-upload input[type=file]").setInputFiles(UPLOAD_PDF_PATH);
		await page.locator(".paideia-mp-status-pane").waitFor();
		ok(
			"status pane shows file name",
			/upload_new\.pdf/.test(await page.locator(".paideia-mp-status-pane").innerText())
		);
		ok("Select Asset enabled with a valid file", await confirm.isEnabled());
		await page.screenshot({ path: path.join(config.outDir, "pc_8_upload_ready.png") });

		// Cancel uploads nothing.
		const before = await page.evaluate(
			async (leadName) =>
				(
					await (
						await fetch(
							`/api/method/paideia_crm.api.v1.application.application.get_application_review?lead=${encodeURIComponent(leadName)}`
						)
					).json()
				).message || null,
			config.lead
		);
		await page.getByRole("button", { name: "Cancel" }).click();
		await dialog.waitFor({ state: "detached" });
		const after = await page.evaluate(
			async (leadName) =>
				(
					await (
						await fetch(
							`/api/method/paideia_crm.api.v1.application.application.get_application_review?lead=${encodeURIComponent(leadName)}`
						)
					).json()
				).message || null,
			config.lead
		);
		ok("Cancel closes without attaching", JSON.stringify(before) === JSON.stringify(after));

		// Bad type is refused client-side.
		await row.getByRole("button", { name: "Replace" }).click();
		await dialog.waitFor();
		await page.locator(".paideia-mp-tab", { hasText: "Upload New" }).click();
		await page.locator(".paideia-mp-upload input[type=file]").setInputFiles({
			name: BAD_UPLOAD_FILENAME,
			mimeType: BAD_UPLOAD_MIME,
			buffer: Buffer.from(BAD_UPLOAD_CONTENT),
		});
		await page.locator(".paideia-mp-status-pane").waitFor();
		const failedText = await page.locator(".paideia-mp-status-pane").innerText();
		ok(
			"bad extension shown as Failed, Select Asset stays disabled",
			(await confirm.isDisabled()) && /fail/i.test(failedText),
			failedText.replace(/\n/g, " ")
		);
		await page.screenshot({ path: path.join(config.outDir, "pc_9_bad_file.png") });

		// Valid upload through Select Asset.
		await page.locator(".paideia-mp-upload input[type=file]").setInputFiles(UPLOAD_PDF_PATH);
		await page.waitForFunction(
			() => !document.querySelector(".paideia-mp-status-pane")?.innerText.match(/fail/i)
		);
		// The attach makes the panel reload and re-draw its rows. Wait for that reload to land, or it
		// can replace the opener button (and drop its focus) in the keyboard check below.
		const reloaded = page.waitForResponse((res) => res.url().includes("get_application_review"));
		await confirm.click();
		await dialog.waitFor({ state: "detached" });
		await reloaded;
		await page.locator(".paideia-doc").nth(1).getByRole("button", { name: "Upload" }).waitFor();
		ok("Upload New attaches via Select Asset", true);

		// Keyboard: Tab trap + Esc + focus restore.
		const opener = page.locator(".paideia-doc").nth(1).getByRole("button", { name: "Upload" });
		await opener.focus();
		await page.keyboard.press("Enter");
		await dialog.waitFor();
		let inside = true;
		for (let i = 0; i < TAB_TRAP_PRESSES; i += 1) {
			await page.keyboard.press("Tab");
			inside =
				inside &&
				(await page.evaluate(() => Boolean(document.activeElement?.closest(".paideia-mp-modal"))));
		}
		ok("Tab stays inside the dialog", inside);
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "detached" });
		ok("Esc closes", true);
		ok(
			"focus returns to the opener",
			await page.evaluate(() => document.activeElement?.textContent?.trim() === "Upload")
		);

		// Mobile width.
		await page.setViewportSize(MOBILE_VIEWPORT);
		await page.locator(".paideia-doc").nth(1).getByRole("button", { name: "Upload" }).click();
		await dialog.waitFor();
		await waitForLoadedCards(page, LEAD_FILE_COUNT);
		const box = await dialog.boundingBox();
		ok(
			"dialog fits 375px width",
			Boolean(box && box.x >= 0 && box.x + box.width <= MOBILE_VIEWPORT.width),
			JSON.stringify(box)
		);
		await page.screenshot({ path: path.join(config.outDir, "pc_10_mobile.png") });
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "detached" });

		// Light theme toggle.
		await page.setViewportSize(DESKTOP_VIEWPORT);
		const light = page.locator('[aria-label="Light"]').first();
		if (await light.count()) {
			await light.click();
			await page.locator(".paideia-doc").nth(1).getByRole("button", { name: "Upload" }).click();
			await dialog.waitFor();
			await waitForLoadedCards(page, LEAD_FILE_COUNT);
			await page.screenshot({ path: path.join(config.outDir, "pc_11_light.png") });
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "detached" });
			ok("light theme screenshot taken", true);
		} else {
			ok("light theme toggle found", false, "no light button by name; check manually");
		}

		ok("no page errors", errors.length === 0, errors.slice(0, MAX_REPORTED_ERRORS).join(" || "));
	} finally {
		await browser.close();
	}

	const passedCount = results.filter((r) => r.pass).length;
	console.log(`\n${passedCount}/${results.length} passed`);
	process.exit(results.every((r) => r.pass) ? 0 : 1);
}

main().catch((err) => {
	console.error("SCRIPT ERROR", err);
	process.exit(2);
});
