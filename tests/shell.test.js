import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { PAGES, pageFromHash } from "../public/shell.js";

/** Read one file of the hosted site. */
const read = (name) => fs.readFileSync(new URL(`../public/${name}`, import.meta.url), "utf8");
const lab = read("index.html");
const otp = read("otp.html");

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
	const labOnly = new Set(["event-column", "workspace", "script-feedback"]);
	for (const name of ["otp.js", "shell.js"]) {
		for (const id of reads(name)) assert.ok(otp.includes(`id="${id}"`) || labOnly.has(id), `${name}: ${id}`);
	}
});

test("a pasted pixel can't run where a phone number and a code are typed", () => {
	assert.match(otp, /http-equiv="Content-Security-Policy" content="default-src 'self'/);
	assert.doesNotMatch(otp, /<script(?![^>]*\ssrc=)/, "inline script");
	assert.doesNotMatch(otp, /(?:src|href)="(?:https?:)?\/\//, "another host");
	assert.doesNotMatch(read("otp.js") + read("shell.js"), /meta_pixel_custom_script|fbq|app\.js/);
});

test("form fields have a label", () => {
	for (const [name, html] of Object.entries({ lab, otp })) {
		for (const [tag] of html.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)) {
			const id = tag.match(/\sid="([^"]+)"/)?.[1];
			const wrapped = /type="(?:radio|checkbox)"/.test(tag);
			assert.ok(wrapped || (id && html.includes(`for="${id}"`)), `${name}: ${tag}`);
		}
	}
});
