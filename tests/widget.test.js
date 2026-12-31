import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { buildWidgetScriptElement, isFreeNgrokHost, parseWidgetSnippet } from "../public/widget-snippet.js";

/**
 * Decode basic HTML character references used inside attribute values.
 *
 * @param {string} raw Raw attribute string.
 * @returns {string} Decoded attribute value.
 */
function decodeHtmlEntities(raw) {
	return raw
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/**
 * Parse an HTML attribute list into an array of `{ name, value }` entries like a browser `NamedNodeMap`.
 *
 * @param {string} attrSource Attribute portion of an opening tag.
 * @returns {Array<{ name: string, value: string }>} Parsed attributes.
 */
function parseHtmlAttributes(attrSource) {
	const attrs = [];
	const seen = new Set();
	const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
	for (const match of attrSource.matchAll(attrRe)) {
		const name = match[1].toLowerCase();
		if (seen.has(name)) continue;
		seen.add(name);
		const rawVal = match[2] ?? match[3] ?? match[4] ?? "";
		attrs.push({ name, value: decodeHtmlEntities(rawVal) });
	}
	return attrs;
}

/**
 * Minimal browser-compatible `DOMParser` stub for testing `parseWidgetSnippet` under `node --test`.
 */
class TestDOMParser {
	/**
	 * Parse an HTML snippet string and expose `querySelectorAll("script")`.
	 *
	 * @param {string} html Raw HTML text.
	 * @param {string} mimeType Expected `"text/html"`.
	 * @returns {{ querySelectorAll: (selector: string) => Array<object> }} Document-like wrapper.
	 */
	parseFromString(html, mimeType) {
		assert.equal(mimeType, "text/html");
		const withoutComments = String(html).replace(/<!--[\s\S]*?-->/g, "");
		const scripts = [];
		const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
		for (const match of withoutComments.matchAll(scriptRe)) {
			const attributes = parseHtmlAttributes(match[1]);
			const byName = new Map(attributes.map((attr) => [attr.name, attr.value]));
			scripts.push({
				attributes,
				textContent: match[2],
				getAttribute(name) {
					const key = String(name).toLowerCase();
					return byName.has(key) ? byName.get(key) : null;
				},
			});
		}
		return {
			querySelectorAll(selector) {
				assert.equal(selector, "script");
				return scripts;
			},
		};
	}
}

const VALID_SNIPPET =
	'<!-- MSuite embed --><script src="https://voice.example.com/widget/v1/widget.js" data-widget-key="wk_123" data-label="Talk to us" data-position="bottom-right" async></script>';

test("parseWidgetSnippet accepts a valid snippet and keeps only src and data-* attributes", () => {
	const parsed = parseWidgetSnippet(VALID_SNIPPET, "", { DOMParser: TestDOMParser });
	assert.equal(parsed.ok, true);
	assert.equal(parsed.src, "https://voice.example.com/widget/v1/widget.js");
	assert.equal(parsed.codeOrigin, "https://voice.example.com");
	assert.equal(parsed.effectiveOrigin, "https://voice.example.com");
	assert.equal(parsed.widgetKey, "wk_123");
	assert.equal(parsed.isNgrokCode, false);
	assert.equal(parsed.isNgrokEffective, false);
	assert.deepEqual(parsed.dataAttributes, [
		["data-widget-key", "wk_123"],
		["data-label", "Talk to us"],
		["data-position", "bottom-right"],
	]);
});

test("parseWidgetSnippet strips non-data-* attributes such as onload, type, id and async", () => {
	const tricky =
		'<script id="evil" type="text/javascript" onload="alert(1)" onerror="alert(2)" crossorigin="anonymous" src="http://127.0.0.1:8007/widget/v1/widget.js?v=1" data-widget-key="k9" data-color="#00697a" async></script>';
	const parsed = parseWidgetSnippet(tricky, "", { DOMParser: TestDOMParser });
	assert.equal(parsed.ok, true);
	assert.equal(parsed.src, "http://127.0.0.1:8007/widget/v1/widget.js?v=1");
	assert.deepEqual(parsed.dataAttributes, [
		["data-widget-key", "k9"],
		["data-color", "#00697a"],
	]);
});

test("parseWidgetSnippet replaces only the origin when an optional address is given", () => {
	const ngrokSnippet =
		'<script src="https://demo-123.ngrok-free.app/prefix/widget/v1/widget.js?lang=en" data-widget-key="wk_ngrok" data-offers="voice callback"></script>';
	const parsed = parseWidgetSnippet(ngrokSnippet, "http://localhost:8007/", { DOMParser: TestDOMParser });
	assert.equal(parsed.ok, true);
	assert.equal(parsed.codeOrigin, "https://demo-123.ngrok-free.app");
	assert.equal(parsed.effectiveOrigin, "http://localhost:8007");
	assert.equal(parsed.src, "http://localhost:8007/prefix/widget/v1/widget.js?lang=en");
	assert.equal(parsed.isNgrokCode, true);
	assert.equal(parsed.isNgrokEffective, false);
});

test("parseWidgetSnippet flags free ngrok origins (.ngrok-free.dev and .ngrok-free.app)", () => {
	for (const host of ["abc.ngrok-free.dev", "ABC.NGROK-FREE.APP", "sub.demo.ngrok-free.app"]) {
		assert.equal(isFreeNgrokHost(host), true, host);
		const parsed = parseWidgetSnippet(
			`<script src="https://${host}:8443/widget/v1/widget.js" data-widget-key="k1"></script>`,
			"",
			{ DOMParser: TestDOMParser },
		);
		assert.equal(parsed.ok, true);
		assert.equal(parsed.isNgrokCode, true);
		assert.equal(parsed.isNgrokEffective, true);
	}
	for (const safeHost of ["notngrok-free.app", "ngrok-free.dev", "voice.example.com", ""]) {
		assert.equal(isFreeNgrokHost(safeHost), false, String(safeHost));
	}
});

test("parseWidgetSnippet gives clear messages for empty, multiple scripts, inline scripts, wrong path and missing key", () => {
	for (const empty of [undefined, null, "", "   \n\t  "]) {
		const res = parseWidgetSnippet(empty, "", { DOMParser: TestDOMParser });
		assert.equal(res.ok, false);
		assert.equal(res.field, "code");
		assert.match(res.error, /Paste the widget code/i);
	}

	const noScript = parseWidgetSnippet("<div>hello</div>", "", { DOMParser: TestDOMParser });
	assert.deepEqual([noScript.ok, noScript.field], [false, "code"]);
	assert.match(noScript.error, /No <script> tag/i);

	const twoScripts = parseWidgetSnippet(`${VALID_SNIPPET}${VALID_SNIPPET}`, "", { DOMParser: TestDOMParser });
	assert.deepEqual([twoScripts.ok, twoScripts.field], [false, "code"]);
	assert.match(twoScripts.error, /only one <script>.*found 2/i);

	const inlineScript = parseWidgetSnippet("<script>fbq('init','123');</script>", "", { DOMParser: TestDOMParser });
	assert.deepEqual([inlineScript.ok, inlineScript.field], [false, "code"]);
	assert.match(inlineScript.error, /Inline scripts are not allowed/i);

	const noSrc = parseWidgetSnippet('<script data-widget-key="k1"></script>', "", { DOMParser: TestDOMParser });
	assert.deepEqual([noSrc.ok, noSrc.field], [false, "code"]);
	assert.match(noSrc.error, /missing a src/i);

	for (const badSrc of [
		'<script src="javascript:alert(1)" data-widget-key="k1"></script>',
		'<script src="ftp://example.com/widget/v1/widget.js" data-widget-key="k1"></script>',
		'<script src="/widget/v1/widget.js" data-widget-key="k1"></script>',
	]) {
		const res = parseWidgetSnippet(badSrc, "", { DOMParser: TestDOMParser });
		assert.deepEqual([res.ok, res.field], [false, "code"], badSrc);
		assert.match(res.error, /http:\/\/ or https:\/\//i);
	}

	for (const wrongPath of [
		'<script src="https://example.com/fbevents.js" data-widget-key="k1"></script>',
		'<script src="https://example.com/evilwidget/v1/widget.js" data-widget-key="k1"></script>',
		'<script src="https://example.com/widget/v1/widget.js/extra" data-widget-key="k1"></script>',
	]) {
		const res = parseWidgetSnippet(wrongPath, "", { DOMParser: TestDOMParser });
		assert.deepEqual([res.ok, res.field], [false, "code"], wrongPath);
		assert.match(res.error, /\/widget\/v1\/widget\.js/);
	}

	for (const noKey of [
		'<script src="https://example.com/widget/v1/widget.js"></script>',
		'<script src="https://example.com/widget/v1/widget.js" data-widget-key=""></script>',
		'<script src="https://example.com/widget/v1/widget.js" data-widget-key="   "></script>',
	]) {
		const res = parseWidgetSnippet(noKey, "", { DOMParser: TestDOMParser });
		assert.deepEqual([res.ok, res.field], [false, "code"], noKey);
		assert.match(res.error, /data-widget-key/);
	}

	for (const badOrigin of ["localhost:8007", "not a url", "ftp://localhost:8007", "javascript:alert(1)"]) {
		const res = parseWidgetSnippet(VALID_SNIPPET, badOrigin, { DOMParser: TestDOMParser });
		assert.deepEqual([res.ok, res.field], [false, "origin"], badOrigin);
		assert.match(res.error, /other address.*http:\/\/ or https:\/\//i);
	}
});

test("buildWidgetScriptElement sets only src and data-* attributes on the created script", () => {
	const parsed = parseWidgetSnippet(VALID_SNIPPET, "", { DOMParser: TestDOMParser });
	assert.equal(parsed.ok, true);
	const setCalls = [];
	const fakeDoc = {
		createElement(tag) {
			assert.equal(tag, "script");
			return {
				src: "",
				setAttribute(name, value) {
					setCalls.push([name, value]);
				},
			};
		},
	};
	const el = buildWidgetScriptElement(fakeDoc, parsed);
	assert.equal(el.src, "https://voice.example.com/widget/v1/widget.js");
	assert.deepEqual(setCalls, [
		["data-widget-key", "wk_123"],
		["data-label", "Talk to us"],
		["data-position", "bottom-right"],
	]);
});

test("widget.html includes the required copy, controls and reload behaviour", () => {
	const html = fs.readFileSync(new URL("../public/widget.html", import.meta.url), "utf8");
	const js = fs.readFileSync(new URL("../public/widget.js", import.meta.url), "utf8");
	assert.match(html, /Apply and run/);
	assert.match(html, /Remove/);
	assert.match(html, /Load the script from another address/);
	assert.match(html, /allowed websites/i);
	assert.match(html, /assistant is not available/i);
	assert.match(html, /paid minutes/i);
	assert.match(js, /window\.location\.reload\(\)/);
	assert.match(js, /addEventListener\("error"/);
});
