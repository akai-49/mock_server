// Read-only keyboard check of the shared Drawer on two other screens (local dev sites only).
// Usage: node drawer_focus_check.js
// Env: BASE_URL, FRAPPE_USER, FRAPPE_PASSWORD (required), PLAYWRIGHT_MODULE (default "playwright"), OUT_DIR (default ./out)
// For each screen: open a drawer from a row, then check that focus lands inside it, Tab never leaves it, and Esc closes it.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const BASE_URL = process.env.BASE_URL;
const USER = process.env.FRAPPE_USER;
const PASSWORD = process.env.FRAPPE_PASSWORD;
const OUT_DIR = process.env.OUT_DIR || "./out";
const PAGE_SETTLE_MS = 5000;
const TAB_PRESSES = 25;
const DRAWER_TIMEOUT_MS = 15000;
const DRAWER_ANIMATION_MS = 600;
// screen name -> list page and the row that opens its drawer
const SCREENS = [
	{ name: "CRM contacts", url: "/msuite/crm/contacts", row: "table tbody tr" },
	{ name: "E-commerce items", url: "/msuite/ecommerce/items", row: '[data-test*="row"], [data-test*="card"]' },
];

// Print one result row and keep it for the summary. Params: name, pass (bool), detail (str). Returns void.
const results = [];
function ok(name, pass, detail = "") {
	results.push(pass);
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

// Check one screen. Params: page, screen ({name, url, row}). Returns void. Side effects: opens and closes a drawer.
async function checkScreen(page, screen) {
	await page.goto(`${BASE_URL}${screen.url}`);
	await page.waitForTimeout(PAGE_SETTLE_MS);
	const skip = page.locator(".tour-skip");
	if (await skip.count()) await skip.first().dispatchEvent("click");
	await page.locator(screen.row).first().click();
	const panel = page.locator(".dr-panel").first();
	await panel.waitFor({ timeout: DRAWER_TIMEOUT_MS });
	await page.waitForTimeout(DRAWER_ANIMATION_MS);
	const inside = () => page.evaluate(() => Boolean(document.activeElement && document.activeElement.closest(".dr-panel")));
	ok(`${screen.name}: focus is inside the drawer after it opens`, await inside());
	let stayed = true;
	for (let i = 0; i < TAB_PRESSES; i += 1) {
		await page.keyboard.press("Tab");
		stayed = stayed && (await inside());
	}
	ok(`${screen.name}: Tab never leaves the drawer (${TAB_PRESSES} presses)`, stayed);
	await page.keyboard.press("Shift+Tab");
	ok(`${screen.name}: Shift+Tab stays inside`, await inside());
	await page.screenshot({ path: path.join(OUT_DIR, `drawer_${screen.name.replace(/\W+/g, "_").toLowerCase()}.png`) });
	await page.keyboard.press("Escape");
	await panel.waitFor({ state: "detached", timeout: DRAWER_TIMEOUT_MS }).catch(() => {});
	ok(`${screen.name}: Esc closes the drawer`, (await page.locator(".dr-panel").count()) === 0);
}

// Entry point: sign in, check each screen, print the total. Exit 0 only if all pass.
async function main() {
	const missing = ["BASE_URL", "FRAPPE_USER", "FRAPPE_PASSWORD"].filter((k) => !process.env[k]);
	if (missing.length) {
		console.error(`Usage: node drawer_focus_check.js; missing env: ${missing.join(", ")}`);
		process.exit(2);
	}
	fs.mkdirSync(OUT_DIR, { recursive: true });
	const require = createRequire(import.meta.url);
	const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	await ctx.request.post(`${BASE_URL}/api/method/login`, { form: { usr: USER, pwd: PASSWORD } });
	const page = await ctx.newPage();
	for (const screen of SCREENS) {
		try {
			await checkScreen(page, screen);
		} catch (err) {
			ok(`${screen.name}: script error`, false, String(err.message).split("\n")[0]);
		}
	}
	await browser.close();
	console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
	process.exit(results.every(Boolean) ? 0 : 1);
}

main();
