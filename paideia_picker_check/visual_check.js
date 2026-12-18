// Read-only visual regression capture for the Paideia application media picker.
// Usage: node visual_check.js <leadName> <outDir>

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const DEFAULT_PLAYWRIGHT_MODULE = "playwright";
const UPLOAD_PDF_PATH = path.join(__dirname, "upload_new.pdf");

const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
const NARROW_VIEWPORT = { width: 375, height: 800 };
const PANEL_TIMEOUT_MS = 30000;
const TOUR_WAIT_MS = 6000; // how long to wait for msuite's first-run tour to show before the checks start
const THEME_SETTLE_MS = 600;
const TARGET_ROW_INDEX = 2; // 3rd document row (never attached by flow_check.js)
const LEAD_FILE_COUNT = 2;
const MINE_MIN_FILE_COUNT = 3;

const LEAD_PDF_NAME = "passport-scan.pdf";
const EMPTY_SEARCH_QUERY = "zzz";
const BAD_UPLOAD_FILENAME = "evil.exe";
const BAD_UPLOAD_MIME = "application/pdf";
const BAD_UPLOAD_CONTENT = "MZ";

const CARET_STYLE_ID = "paideia-vc-no-caret";
const THEMES = [
	{ name: "light", ariaLabel: "Light" },
	{ name: "dark", ariaLabel: "Dark" },
];

/**
 * Load and validate CLI arguments and environment configuration.
 *
 * @returns {{ lead: string, outDir: string, baseUrl: string, user: string, password: string, playwrightModule: string }} Config object.
 * @sideEffects Exits process with code 1 if required arguments or env vars are missing.
 */
function loadConfig() {
	const lead = (process.argv[2] || "").trim();
	const rawOutDir = (process.argv[3] || "").trim();
	const baseUrl = (process.env.BASE_URL || "").trim().replace(/\/+$/, "");
	const user = (process.env.FRAPPE_USER || "").trim();
	const password = process.env.FRAPPE_PASSWORD || "";
	const playwrightModule = (process.env.PLAYWRIGHT_MODULE || "").trim() || DEFAULT_PLAYWRIGHT_MODULE;

	const missing = [];
	if (!baseUrl) missing.push("BASE_URL");
	if (!user) missing.push("FRAPPE_USER");
	if (!password) missing.push("FRAPPE_PASSWORD");

	if (!lead || !rawOutDir || missing.length > 0) {
		if (!lead || !rawOutDir) console.error("Usage: node visual_check.js <leadName> <outDir>");
		if (missing.length > 0) {
			console.error(`Error: missing required environment variable(s): ${missing.join(", ")}`);
		}
		process.exit(1);
	}

	return {
		lead,
		outDir: path.resolve(rawOutDir),
		baseUrl,
		user,
		password,
		playwrightModule,
	};
}

/**
 * Switch the msuite UI theme via its aria-label toggle button and wait for transitions to settle.
 *
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {string} ariaLabel - Accessible label of the theme toggle ("Light" or "Dark").
 * @returns {Promise<void>}
 * @sideEffects Updates document theme state in the browser.
 */
async function setTheme(page, ariaLabel) {
	await page.locator(`[aria-label="${ariaLabel}"]`).first().click();
	await page.waitForTimeout(THEME_SETTLE_MS);
}

/**
 * Open the media picker dialog from the 3rd document row's Upload button.
 *
 * @param {import("playwright").Page} page - Playwright page instance.
 * @returns {Promise<import("playwright").Locator>} Dialog locator.
 * @sideEffects Opens the modal without modifying any attachments.
 */
async function openPicker(page) {
	const row = page.locator(".paideia-doc").nth(TARGET_ROW_INDEX);
	await row.getByRole("button", { name: "Upload" }).click();
	const dialog = page.locator(".paideia-mp-modal");
	await dialog.waitFor();
	return dialog;
}

/**
 * Close the open media picker dialog with Escape and wait for detachment.
 *
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {import("playwright").Locator} dialog - Dialog locator.
 * @returns {Promise<void>}
 * @sideEffects Closes the modal.
 */
async function closePicker(page, dialog) {
	await page.keyboard.press("Escape");
	await dialog.waitFor({ state: "detached" });
}

/**
 * Wait until at least `minCount` non-shimmer cards are rendered in the picker grid.
 *
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {number} minCount - Minimum number of cards expected.
 * @returns {Promise<void>}
 * @sideEffects Polls browser DOM.
 */
async function waitForCards(page, minCount) {
	await page.waitForFunction(
		(expected) =>
			document.querySelectorAll(".paideia-mp-asset-name").length >= expected &&
			!document.querySelector(".paideia-mp-card--shimmer"),
		minCount
	);
}

/**
 * Stabilize the modal for deterministic screenshots: inject transparent caret style,
 * blur the search input, move mouse away from hover targets, and wait for all modal
 * shimmers and CSS animations/transitions to complete.
 *
 * @param {import("playwright").Page} page - Playwright page instance.
 * @returns {Promise<void>}
 * @sideEffects Injects a CSS style element into document.head and blurs search input if focused.
 */
async function stabilizeModal(page) {
	await page.evaluate((styleId) => {
		if (!document.getElementById(styleId)) {
			const style = document.createElement("style");
			style.id = styleId;
			style.textContent = "* { caret-color: transparent !important; }";
			document.head.appendChild(style);
		}
		const search = document.querySelector(".paideia-mp-search-input");
		if (search instanceof HTMLElement && document.activeElement === search) {
			search.blur();
		}
	}, CARET_STYLE_ID);
	await page.mouse.move(0, 0);
	await page.waitForFunction(() => {
		const modal = document.querySelector(".paideia-mp-modal");
		if (!modal) return false;
		if (modal.querySelector(".paideia-mp-card--shimmer")) return false;
		return modal.getAnimations({ subtree: true }).length === 0;
	});
}

/**
 * Capture a deterministic element screenshot of only the `.paideia-mp-modal` dialog.
 *
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {import("playwright").Locator} dialog - Dialog locator.
 * @param {string} outDir - Output directory path.
 * @param {string} filename - Output PNG filename.
 * @returns {Promise<void>}
 * @sideEffects Writes PNG file to outDir.
 */
async function snapModal(page, dialog, outDir, filename) {
	await stabilizeModal(page);
	await dialog.screenshot({ path: path.join(outDir, filename) });
	console.log(`CAPTURED  ${filename}`);
}

/**
 * Capture all 8 media picker visual states for a single theme.
 *
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {string} outDir - Output directory path.
 * @param {{ name: string, ariaLabel: string }} theme - Theme descriptor.
 * @returns {Promise<void>}
 * @sideEffects Switches theme and writes 8 PNG files to outDir.
 */
async function captureThemeStates(page, outDir, theme) {
	await setTheme(page, theme.ariaLabel);

	// 01: Lead scope
	let dialog = await openPicker(page);
	await waitForCards(page, LEAD_FILE_COUNT);
	await snapModal(page, dialog, outDir, `${theme.name}_01_lead_scope.png`);
	await closePicker(page, dialog);

	// 02: My recent scope
	dialog = await openPicker(page);
	await waitForCards(page, LEAD_FILE_COUNT);
	await page.getByRole("button", { name: "My recent" }).click();
	await waitForCards(page, MINE_MIN_FILE_COUNT);
	await snapModal(page, dialog, outDir, `${theme.name}_02_mine_scope.png`);
	await closePicker(page, dialog);

	// 03: Card selected
	dialog = await openPicker(page);
	await waitForCards(page, LEAD_FILE_COUNT);
	await page.locator(".paideia-mp-card", { hasText: LEAD_PDF_NAME }).click();
	await page.locator(".paideia-mp-card.is-selected").waitFor();
	await snapModal(page, dialog, outDir, `${theme.name}_03_card_selected.png`);
	await closePicker(page, dialog);

	// 04: Search empty state
	dialog = await openPicker(page);
	await waitForCards(page, LEAD_FILE_COUNT);
	await page.locator(".paideia-mp-search-input").fill(EMPTY_SEARCH_QUERY);
	await page.locator(".paideia-mp-empty").waitFor();
	await snapModal(page, dialog, outDir, `${theme.name}_04_search_empty.png`);
	await closePicker(page, dialog);

	// 05: Upload New empty
	dialog = await openPicker(page);
	await page.locator(".paideia-mp-tab", { hasText: "Upload New" }).click();
	await page.locator(".paideia-mp-dropzone").waitFor();
	await snapModal(page, dialog, outDir, `${theme.name}_05_upload_empty.png`);
	await closePicker(page, dialog);

	// 06: Upload New status Ready
	dialog = await openPicker(page);
	await page.locator(".paideia-mp-tab", { hasText: "Upload New" }).click();
	await page.locator(".paideia-mp-upload input[type=file]").setInputFiles(UPLOAD_PDF_PATH);
	await page.locator(".paideia-mp-status-label.is-ready").waitFor();
	await snapModal(page, dialog, outDir, `${theme.name}_06_status_ready.png`);
	await closePicker(page, dialog);

	// 07: Upload New status Failed
	dialog = await openPicker(page);
	await page.locator(".paideia-mp-tab", { hasText: "Upload New" }).click();
	await page.locator(".paideia-mp-upload input[type=file]").setInputFiles({
		name: BAD_UPLOAD_FILENAME,
		mimeType: BAD_UPLOAD_MIME,
		buffer: Buffer.from(BAD_UPLOAD_CONTENT),
	});
	await page.locator(".paideia-mp-status-label.is-failed").waitFor();
	await snapModal(page, dialog, outDir, `${theme.name}_07_status_failed.png`);
	await closePicker(page, dialog);

	// 08: Dropzone dragover
	dialog = await openPicker(page);
	await page.locator(".paideia-mp-tab", { hasText: "Upload New" }).click();
	await page.locator(".paideia-mp-dropzone").waitFor();
	await page.evaluate(() => {
		const dz = document.querySelector(".paideia-mp-dropzone");
		if (!dz) return;
		const ev = new DragEvent("dragover", {
			bubbles: true,
			cancelable: true,
			dataTransfer: new DataTransfer(),
		});
		dz.dispatchEvent(ev);
	});
	await page.locator(".paideia-mp-dropzone.is-dragover").waitFor();
	await snapModal(page, dialog, outDir, `${theme.name}_08_dropzone_dragover.png`);
	await closePicker(page, dialog);
}

/**
 * Entrypoint: log in, open the seeded lead's Application Details panel, capture all 17
 * read-only dialog screenshots (8 light + 8 dark + 1 narrow light), and restore Light theme.
 *
 * @returns {Promise<void>}
 * @sideEffects Writes 17 PNG files into config.outDir; does not mutate any lead data.
 */
async function main() {
	const config = loadConfig();
	fs.mkdirSync(config.outDir, { recursive: true });

	const { chromium } = require(config.playwrightModule);
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	const ctx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
	try {
		const login = await ctx.request.post(`${config.baseUrl}/api/method/login`, {
			form: { usr: config.user, pwd: config.password },
		});
		if (!login.ok()) {
			throw new Error(`Login failed with status ${login.status()}`);
		}

		const page = await ctx.newPage();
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
		await page.evaluate(() => document.fonts.ready);

		for (const theme of THEMES) {
			await captureThemeStates(page, config.outDir, theme);
		}

		// Narrow 375px Light theme shot.
		await setTheme(page, "Light");
		await page.setViewportSize(NARROW_VIEWPORT);
		const dialog = await openPicker(page);
		await waitForCards(page, LEAD_FILE_COUNT);
		await snapModal(page, dialog, config.outDir, "narrow_light_01_lead_scope.png");
		await closePicker(page, dialog);
		await page.setViewportSize(DESKTOP_VIEWPORT);
	} finally {
		await browser.close();
	}
}

main().catch((err) => {
	console.error("SCRIPT ERROR", err);
	process.exit(1);
});
