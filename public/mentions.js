/**
 * Pure ESM logic for extracting, grouping, summarizing, and exporting
 * MSuite Social Mention webhook payloads. Safe for both browser and Node.js.
 */

export const MAX_FIELD_LENGTH = 500;
export const MAX_TEXT_LENGTH = 2000;
export const MAX_URL_LENGTH = 2048;
export const UNKNOWN_USER_LABEL = "(unknown)";
export const WRAPPER_PATHS = ["doc", "data", "record", "payload", "message.doc"];

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const CSV_QUOTE_RE = /[",\n\r]/;

/**
 * Default dotted-path mapping from logical mention fields to MSuite Social Mention snapshot keys.
 */
export const DEFAULT_FIELD_MAP = {
	username: "username",
	senderId: "sender_id",
	type: "interaction_type",
	platform: "platform",
	account: "social_account",
	text: "text",
	link: "permalink",
	at: "mentioned_at",
	dedupeKey: "dedupe_key",
};

/**
 * Check whether a value is a non-null, non-array plain object.
 *
 * @param {unknown} value Candidate value.
 * @returns {boolean} True if plain object.
 */
function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read a dotted-path property from an object safely.
 *
 * @param {Record<string, unknown>} obj Source object.
 * @param {string} dottedPath Property path such as `"message.doc"` or `"actor.handle"`.
 * @returns {unknown} Resolved value or `undefined`.
 */
export function getByPath(obj, dottedPath) {
	if (!isPlainObject(obj) || typeof dottedPath !== "string" || !dottedPath.trim()) {
		return undefined;
	}
	const parts = dottedPath.trim().split(".");
	let current = obj;
	for (const part of parts) {
		if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, part)) {
			return undefined;
		}
		current = current[part];
	}
	return current;
}

/**
 * Coerce an untrusted value to a trimmed string capped at `maxLen` Unicode code points.
 * Rejects nested objects/arrays to avoid `"[object Object]"`.
 *
 * @param {unknown} value Untrusted input value.
 * @param {number} [maxLen] Maximum character (code point) length.
 * @returns {string} Sanitized string.
 */
function coerceString(value, maxLen = MAX_FIELD_LENGTH) {
	if (value === null || value === undefined) return "";
	if (typeof value === "object" || typeof value === "function" || typeof value === "symbol") {
		return "";
	}
	const trimmed = String(value).trim();
	if (!trimmed) return "";
	const chars = Array.from(trimmed);
	return chars.length > maxLen ? chars.slice(0, maxLen).join("") : trimmed;
}

/**
 * Validate and normalize a URL, allowing only `http:` and `https:` protocols.
 *
 * @param {unknown} value Candidate URL value.
 * @returns {string} Safe HTTP(S) URL string, or `""` if invalid/unsafe.
 */
export function safeHttpUrl(value) {
	const str = coerceString(value, MAX_URL_LENGTH);
	if (!str) return "";
	try {
		const parsed = new URL(str);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return "";
		}
		return parsed.href;
	} catch {
		return "";
	}
}

/**
 * Parse a JSON string safely, returning `null` if invalid or not a plain object.
 *
 * @param {unknown} rawBody Raw body string.
 * @returns {Record<string, unknown>|null} Parsed object or `null`.
 */
function tryParseJsonObject(rawBody) {
	if (typeof rawBody !== "string") return null;
	const trimmed = rawBody.trim();
	if (!trimmed) return null;
	try {
		const parsed = JSON.parse(trimmed);
		return isPlainObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Check whether an object contains at least one mapped mention field with a usable primitive value.
 *
 * @param {Record<string, unknown>} candidate Candidate snapshot object.
 * @param {Record<string, string>} fieldMap Active field map.
 * @returns {boolean} True if at least one mapped field is present and non-empty.
 */
function hasAnyMappedField(candidate, fieldMap) {
	if (!isPlainObject(candidate)) return false;
	for (const path of Object.values(fieldMap)) {
		const val = getByPath(candidate, path);
		if (val !== undefined && val !== null && typeof val !== "object") {
			if (String(val).trim() !== "") return true;
		}
	}
	return false;
}

/**
 * Locate the mention snapshot object directly or inside one of the supported wrapper paths.
 *
 * @param {Record<string, unknown>} root Parsed JSON root object.
 * @param {Record<string, string>} fieldMap Active field map.
 * @returns {Record<string, unknown>|null} Resolved snapshot object or `null`.
 */
function unwrapSnapshot(root, fieldMap) {
	if (!isPlainObject(root)) return null;
	if (hasAnyMappedField(root, fieldMap)) return root;
	for (const wrapperPath of WRAPPER_PATHS) {
		const nested = getByPath(root, wrapperPath);
		if (isPlainObject(nested) && hasAnyMappedField(nested, fieldMap)) {
			return nested;
		}
	}
	return null;
}

/**
 * Parse a timestamp string to epoch milliseconds for ordering, or `NaN` if unparseable.
 *
 * @param {string} at Timestamp string.
 * @returns {number} Epoch milliseconds or `NaN`.
 */
function parseTimeMs(at) {
	if (!at) return NaN;
	return Date.parse(at);
}

/**
 * Compare two timestamp strings (`a` vs `b`), returning > 0 if `a` is newer than `b`.
 *
 * @param {string} a First timestamp.
 * @param {string} b Second timestamp.
 * @returns {number} Comparison sign.
 */
function compareTimestamps(a, b) {
	const ta = parseTimeMs(a);
	const tb = parseTimeMs(b);
	if (Number.isFinite(ta) && Number.isFinite(tb)) {
		return ta - tb;
	}
	if (Number.isFinite(ta)) return 1;
	if (Number.isFinite(tb)) return -1;
	return String(a || "").localeCompare(String(b || ""));
}

/**
 * Extract a normalized mention object from a captured webhook request record.
 *
 * @param {Record<string, unknown>|null} requestRecord Captured request record from `/api/webhook/requests`.
 * @param {Record<string, string>} [fieldMap] Optional dotted-path field map override.
 * @returns {{ key: string, who: string, whoId: string, type: string, platform: string, account: string, text: string, link: string, at: string, requestId: string, isTest: boolean } | null}
 */
export function extractMention(requestRecord, fieldMap = DEFAULT_FIELD_MAP) {
	if (!isPlainObject(requestRecord)) return null;

	const activeMap = { ...DEFAULT_FIELD_MAP, ...(isPlainObject(fieldMap) ? fieldMap : {}) };
	const rootJson = isPlainObject(requestRecord.parsedJson)
		? requestRecord.parsedJson
		: tryParseJsonObject(requestRecord.rawBody);

	const snapshot = unwrapSnapshot(rootJson, activeMap);
	if (!snapshot) return null;

	const username = coerceString(getByPath(snapshot, activeMap.username));
	const senderId = coerceString(getByPath(snapshot, activeMap.senderId));
	const who = username || senderId || UNKNOWN_USER_LABEL;

	const requestId = coerceString(requestRecord.id);
	const dedupeKey = coerceString(getByPath(snapshot, activeMap.dedupeKey));
	const key = dedupeKey || requestId;

	const mentionedAt = coerceString(getByPath(snapshot, activeMap.at));
	const fallbackTime = coerceString(requestRecord.time);
	const at = mentionedAt || fallbackTime;

	const headerTest =
		isPlainObject(requestRecord.headers) &&
		String(requestRecord.headers["x-msuite-test"] || "").trim().toLowerCase() === "true";
	const verdictTest = isPlainObject(requestRecord.verdict) && Boolean(requestRecord.verdict.testMode);

	return {
		key,
		who,
		whoId: senderId,
		type: coerceString(getByPath(snapshot, activeMap.type)),
		platform: coerceString(getByPath(snapshot, activeMap.platform)),
		account: coerceString(getByPath(snapshot, activeMap.account)),
		text: coerceString(getByPath(snapshot, activeMap.text), MAX_TEXT_LENGTH),
		link: safeHttpUrl(getByPath(snapshot, activeMap.link)),
		at,
		requestId,
		isTest: Boolean(verdictTest || headerTest),
	};
}

/**
 * Group extracted mentions by user (`who`), deduplicating repeated `key` values,
 * and sort by `count` descending then `lastAt` descending.
 *
 * @param {Array<ReturnType<typeof extractMention>>} mentions Extracted mention records.
 * @returns {Array<{ who: string, whoId: string, count: number, firstAt: string, lastAt: string, types: Record<string, number>, platforms: string[], latest: { text: string, link: string, at: string }, mentions: Array<NonNullable<ReturnType<typeof extractMention>>> }>}
 */
export function groupByUser(mentions = []) {
	if (!Array.isArray(mentions)) return [];

	const seenKeys = new Set();
	const groups = new Map();

	for (const mention of mentions) {
		if (!isPlainObject(mention)) continue;
		if (mention.key) {
			if (seenKeys.has(mention.key)) continue;
			seenKeys.add(mention.key);
		}

		const who = mention.who || UNKNOWN_USER_LABEL;
		let group = groups.get(who);
		if (!group) {
			group = {
				who,
				whoId: mention.whoId || "",
				count: 0,
				firstAt: mention.at || "",
				lastAt: mention.at || "",
				types: {},
				platformsSet: new Set(),
				latest: {
					text: mention.text || "",
					link: mention.link || "",
					at: mention.at || "",
				},
				mentions: [],
			};
			groups.set(who, group);
		}

		group.count += 1;
		if (!group.whoId && mention.whoId) {
			group.whoId = mention.whoId;
		}
		if (mention.type) {
			group.types[mention.type] = (group.types[mention.type] || 0) + 1;
		}
		if (mention.platform) {
			group.platformsSet.add(mention.platform);
		}

		if (mention.at) {
			if (!group.firstAt || compareTimestamps(mention.at, group.firstAt) < 0) {
				group.firstAt = mention.at;
			}
			if (!group.lastAt || compareTimestamps(mention.at, group.lastAt) >= 0) {
				group.lastAt = mention.at;
				group.latest = {
					text: mention.text || "",
					link: mention.link || "",
					at: mention.at || "",
				};
			}
		}

		group.mentions.push(mention);
	}

	const result = Array.from(groups.values()).map((g) => {
		g.mentions.sort((a, b) => compareTimestamps(b.at, a.at));
		return {
			who: g.who,
			whoId: g.whoId,
			count: g.count,
			firstAt: g.firstAt,
			lastAt: g.lastAt,
			types: g.types,
			platforms: Array.from(g.platformsSet).sort(),
			latest: g.latest,
			mentions: g.mentions,
		};
	});

	result.sort((a, b) => {
		if (b.count !== a.count) return b.count - a.count;
		const timeDiff = compareTimestamps(b.lastAt, a.lastAt);
		if (timeDiff !== 0) return timeDiff;
		return a.who.localeCompare(b.who);
	});

	return result;
}

/**
 * Compute aggregate summary statistics from grouped user mentions.
 *
 * @param {ReturnType<typeof groupByUser>} groups Grouped user mention records.
 * @returns {{ totalMentions: number, uniqueUsers: number, topUser: string|null, byType: Record<string, number> }}
 */
export function summarize(groups = []) {
	if (!Array.isArray(groups) || groups.length === 0) {
		return {
			totalMentions: 0,
			uniqueUsers: 0,
			topUser: null,
			byType: {},
		};
	}

	let totalMentions = 0;
	const byType = {};
	let topGroup = groups[0];

	for (const g of groups) {
		if (!isPlainObject(g)) continue;
		totalMentions += Number(g.count) || 0;
		if (
			(Number(g.count) || 0) > (Number(topGroup.count) || 0) ||
			((Number(g.count) || 0) === (Number(topGroup.count) || 0) &&
				compareTimestamps(g.lastAt, topGroup.lastAt) > 0)
		) {
			topGroup = g;
		}
		if (isPlainObject(g.types)) {
			for (const [type, count] of Object.entries(g.types)) {
				byType[type] = (byType[type] || 0) + (Number(count) || 0);
			}
		}
	}

	return {
		totalMentions,
		uniqueUsers: groups.length,
		topUser: topGroup?.who || null,
		byType,
	};
}

/**
 * Neutralize spreadsheet formula injection and apply RFC-4180 CSV cell escaping.
 *
 * @param {unknown} value Cell value.
 * @returns {string} Escaped CSV cell.
 */
function formatCsvCell(value) {
	let str = value === null || value === undefined ? "" : String(value);
	if (FORMULA_PREFIX_RE.test(str)) {
		str = `'${str}`;
	}
	if (CSV_QUOTE_RE.test(str)) {
		return `"${str.replace(/"/g, '""')}"`;
	}
	return str;
}

/**
 * Serialize grouped user mentions into CSV text with formula-injection protection.
 *
 * @param {ReturnType<typeof groupByUser>} groups Grouped user mention records.
 * @returns {string} CSV document string.
 */
export function toCsv(groups = []) {
	const header = [
		"User",
		"User ID",
		"Count",
		"First Mentioned",
		"Last Mentioned",
		"Types",
		"Platforms",
		"Latest Text",
		"Latest Link",
	];
	const rows = [header.map(formatCsvCell).join(",")];

	for (const g of Array.isArray(groups) ? groups : []) {
		const typesStr = isPlainObject(g.types)
			? Object.entries(g.types)
					.map(([k, v]) => `${k}:${v}`)
					.join("; ")
			: "";
		const platformsStr = Array.isArray(g.platforms) ? g.platforms.join("; ") : "";
		rows.push(
			[
				g.who || "",
				g.whoId || "",
				g.count ?? 0,
				g.firstAt || "",
				g.lastAt || "",
				typesStr,
				platformsStr,
				g.latest?.text || "",
				g.latest?.link || "",
			]
				.map(formatCsvCell)
				.join(","),
		);
	}

	return rows.join("\n");
}
