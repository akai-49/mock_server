import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { PAGES, pageFromHash } from "../public/shell.js";

/** Read one file of the hosted site. */
const read = (name) => fs.readFileSync(new URL(`../public/${name}`, import.meta.url), "utf8");
const lab = read("index.html");
const otp = read("otp.html");
const calls = read("calls.html");
const widget = read("widget.html");

test("the sidebar lists every feature once, in groups", () => {
	assert.deepEqual(
		PAGES.map((p) => `${p.group}/${p.label}`),
		[
			"Meta/Pixel setup",
			"Meta/Events",
			"Meta/Lead form",
			"Meta/Shop funnel",
			"Meta/How it works",
			"Meta/Audience scenarios",
			"Webhooks/Receive",
			"Webhooks/Send",
			"Webhooks/Mentions",
			"Calling/Calls",
			"Calling/Website widget",
			"Sign-in/OTP codes",
		],
	);
	assert.equal(new Set(PAGES.map((p) => p.id)).size, PAGES.length);
});

test("an address opens its page, and anything else opens Pixel setup", () => {
	for (const page of PAGES.filter((p) => p.panel)) assert.equal(pageFromHash(`#${page.id}`).id, page.id);
	for (const hash of ["", "#", "#nope", "#otp", "#__proto__", "#constructor", "#events/x", "#%E0%A4%A", undefined]) {
		assert.equal(pageFromHash(hash).id, "setup", String(hash));
	}
});

test("every page has its panel, and no address matches an element ID", () => {
	const ids = [...lab.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], "an ID is used twice");
	for (const page of PAGES) {
		if (page.panel) assert.ok(ids.includes(page.panel), page.panel);
		assert.ok(!ids.includes(page.id), `#${page.id} would make the browser jump`);
	}
	assert.equal([...lab.matchAll(/class="tab-panel/g)].length, PAGES.filter((p) => p.panel).length);
});

test("every ID that a script reads is on its page", () => {
	const reads = (name) => [...read(name).matchAll(/(?:getElementById|\$)\("([\w-]+)"\)/g)].map((m) => m[1]);
	// made by a script, or optional in the code that reads it
	const elsewhere = new Set(["dynamic-meta-pixel", "funnel-search"]);
	for (const name of ["app.js", "webhook-lab.js", "audience-lab.js", "shell.js"]) {
		for (const id of reads(name)) assert.ok(lab.includes(`id="${id}"`) || elsewhere.has(id), `${name}: ${id}`);
	}
	const labOnly = new Set(["event-column", "workspace", "script-feedback", "strip"]);
	for (const [html, script] of [[otp, "otp.js"], [calls, "calls.js"], [calls, "notes.js"], [widget, "widget.js"]]) {
		for (const name of [script, "shell.js"]) {
			for (const id of reads(name)) assert.ok(html.includes(`id="${id}"`) || labOnly.has(id), `${name}: ${id}`);
		}
	}
});

test("a pasted pixel can't run where a phone number, a code or the widget is used", () => {
	for (const html of [otp, calls, widget]) {
		assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'self'/);
		assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/, "inline script");
		assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\//, "another host");
	}
	assert.doesNotMatch(
		read("otp.js") + read("calls.js") + read("notes.js") + read("shell.js") + read("widget.js") + read("widget-snippet.js"),
		/meta_pixel_custom_script|fbq|app\.js/,
	);
});

test("website widget CSP allows external widget scripts, blob worklets, shadow styles and ws/fetch, without inline scripts", () => {
	const csp = widget.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] || "";
	assert.match(csp, /\bscript-src 'self' http: https: blob:;/);
	assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
	assert.doesNotMatch(csp, /script-src[^;]*'unsafe-eval'/);
	assert.match(csp, /\bstyle-src 'self' 'unsafe-inline';/);
	assert.match(csp, /\bconnect-src 'self' http: https: ws: wss:;/);
	assert.match(csp, /\bworker-src 'self' blob:;/);
	assert.match(csp, /\bbase-uri 'none';/);
	assert.match(csp, /\bform-action 'self'$/);
	assert.doesNotMatch(read("widget.js") + read("widget-snippet.js"), /innerHTML|insertAdjacentHTML|document\.write/);
});

test("the sound of a call is only in the phone of the package, which keeps it through a refresh", () => {
	assert.doesNotMatch(read("calls.js"), /startBrowserCall|receiveCalls|ws_url|window\.open/);
	assert.match(read("calls.js"), /mountPhone/);
	assert.match(calls, /connect-src 'self' [^;]*wss:/); // else the browser blocks the sound
});

test("form fields have a label", () => {
	for (const [name, html] of Object.entries({ lab, otp, calls, widget })) {
		for (const [tag] of html.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)) {
			const id = tag.match(/\sid="([^"]+)"/)?.[1];
			const wrapped = /type="(?:radio|checkbox)"/.test(tag);
			assert.ok(wrapped || (id && html.includes(`for="${id}"`)), `${name}: ${tag}`);
		}
	}
});

test("all documents set the theme before they are drawn, and load nothing from other hosts", () => {
	for (const [name, html] of Object.entries({ lab, otp, calls, widget })) {
		assert.ok(html.indexOf('src="/theme.js"') < html.indexOf('href="/styles.css"'), name);
	}
	const fonts = [...read("styles.css").matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]);
	assert.equal(fonts.length, 3);
	for (const font of fonts) assert.ok(fs.existsSync(new URL(`../public${font}`, import.meta.url)), font);
});

test("text is easy to read on its background in both themes", () => {
	const css = read("styles.css");
	/** The colors of one rule, as `{name: [light, dark]}`. */
	const colors = (selector) => {
		const start = css.indexOf(`\n${selector} {`);
		const rule = css.slice(start, css.indexOf("\n}", start));
		return Object.fromEntries([...rule.matchAll(/--([\w-]+): (?:light-dark\((#\w{6}), (#\w{6})\)|(#\w{6}))/g)].map((m) => [m[1], [m[2] ?? m[4], m[3] ?? m[4]]]));
	};
	const luminance = (hex) => {
		const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const ratio = (one, two) => {
		const [light, dark] = [luminance(one), luminance(two)].sort((x, y) => y - x);
		return (light + 0.05) / (dark + 0.05);
	};
	const root = colors(":root");
	const back = { ...root, ...colors(".back"), page: root.out };
	const text = [["ink", "page"], ["ink", "cell"], ["ink", "calm"], ["ink", "code"], ["soft", "page"], ["act", "page"], ["on-act", "act"], ["good", "page"], ["bad", "page"], ["bad", "cell"], ["good", "cell"]];
	const frame = [["side-ink", "side"], ["side-soft", "side"], ["on-side-on", "side-on"], ["side-ink", "side-cell"], ["on-amber", "amber"], ["on-ok", "ok"]];
	for (const [name, palette, pairs] of [["work", root, [...text, ...frame, ["soft", "cell"]]], ["back", back, text]]) {
		for (const [one, two] of pairs) {
			for (const theme of [0, 1]) {
				assert.ok(ratio(palette[one][theme], palette[two][theme]) >= 4.5, `${name}, ${theme ? "dark" : "light"}: ${one} on ${two}`);
			}
		}
	}
});
