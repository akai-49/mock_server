/**
 * Bucket-scoped storage for Webhook Lab requests and configuration.
 *
 * Automatically uses Upstash Redis REST when `UPSTASH_REDIS_REST_URL` and
 * `UPSTASH_REDIS_REST_TOKEN` are set, and falls back to an in-memory Map for
 * local `npm start` and unit tests.
 *
 * NOTE: Vercel serverless instances do not share process memory across
 * invocations or regions, so hosted deployments MUST configure Upstash Redis.
 */

export const MAX_REQUESTS_PER_BUCKET = Number(process.env.MAX_REQUESTS_PER_BUCKET) || 200;
export const BUCKET_TTL_SECONDS = Number(process.env.BUCKET_TTL_SECONDS) || 86400;
export const MAX_DELAY_SECONDS = Number(process.env.MAX_DELAY_SECONDS) || 10;
export const BUCKET_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const DEFAULT_CONFIG = {
	replyStatus: 200,
	delaySeconds: 0,
	replyBody: '{"ok":true}',
	failNext: 0,
	dropNext: 0,
	secret: "",
};

/**
 * Validate a webhook bucket identifier against `^[A-Za-z0-9_-]{8,64}$`.
 *
 * @param {unknown} bucket Candidate bucket id.
 * @returns {string} Validated bucket id.
 * @throws {Error} When the bucket id is missing or malformed.
 */
export function validateBucketId(bucket) {
	if (typeof bucket !== "string" || !BUCKET_ID_RE.test(bucket)) {
		const err = new Error("Invalid bucket id. Must match ^[A-Za-z0-9_-]{8,64}$.");
		err.statusCode = 400;
		throw err;
	}
	return bucket;
}

/**
 * Parse a non-negative integer counter, falling back to `fallback` when undefined.
 *
 * @param {unknown} raw Raw input value.
 * @param {number} fallback Fallback value.
 * @returns {number} Non-negative integer.
 */
function parseNonNegativeInt(raw, fallback) {
	return raw !== undefined ? Math.max(0, Math.floor(Number(raw) || 0)) : fallback;
}

/**
 * Clamp a list limit between 1 and `maxRequestsPerBucket`.
 *
 * @param {unknown} limit Requested limit.
 * @param {number} maxRequestsPerBucket Configured bucket cap.
 * @returns {number} Clamped limit.
 */
function clampListLimit(limit, maxRequestsPerBucket) {
	return Math.max(1, Math.min(Number(limit) || maxRequestsPerBucket, maxRequestsPerBucket));
}

/**
 * Normalize and clamp a bucket configuration object.
 *
 * @param {Record<string, unknown>} raw Raw config input.
 * @param {Record<string, unknown>} [existing] Previous config to merge with.
 * @returns {{ replyStatus: number, delaySeconds: number, replyBody: string, failNext: number, dropNext: number, secret: string }} Normalized config.
 */
export function normalizeConfig(raw = {}, existing = DEFAULT_CONFIG) {
	const base = { ...DEFAULT_CONFIG, ...existing };
	const statusRaw = raw.replyStatus ?? raw.reply_status ?? base.replyStatus;
	const statusNum = Number(statusRaw);
	const replyStatus =
		Number.isInteger(statusNum) && statusNum >= 100 && statusNum <= 599 ? statusNum : base.replyStatus;

	const delayRaw = raw.delaySeconds ?? raw.delay_seconds ?? base.delaySeconds;
	const delayNum = Number(delayRaw);
	const delaySeconds =
		Number.isFinite(delayNum) && delayNum >= 0 ? Math.min(delayNum, MAX_DELAY_SECONDS) : base.delaySeconds;

	const bodyRaw = raw.replyBody ?? raw.reply_body;
	const replyBody = typeof bodyRaw === "string" ? bodyRaw : base.replyBody;

	const failNext = parseNonNegativeInt(raw.failNext ?? raw.fail_next, base.failNext);
	const dropNext = parseNonNegativeInt(raw.dropNext ?? raw.drop_next, base.dropNext);

	const secret = typeof raw.secret === "string" ? raw.secret : base.secret;

	return { replyStatus, delaySeconds, replyBody, failNext, dropNext, secret };
}

/**
 * Create an in-memory Map-backed store for local development and tests.
 *
 * @param {{ maxRequestsPerBucket?: number, ttlSeconds?: number }} [opts] Optional limits.
 * @returns {object} Store instance implementing the shared storage interface.
 */
export function createMemoryStore({
	maxRequestsPerBucket = MAX_REQUESTS_PER_BUCKET,
	ttlSeconds = BUCKET_TTL_SECONDS,
} = {}) {
	const requestsMap = new Map();
	const configsMap = new Map();
	const timersMap = new Map();

	/**
	 * Refresh TTL eviction timer for a bucket in memory.
	 *
	 * @param {string} bucket Validated bucket id.
	 */
	function touchBucket(bucket) {
		const prev = timersMap.get(bucket);
		if (prev) clearTimeout(prev);
		const timer = setTimeout(() => {
			requestsMap.delete(bucket);
			configsMap.delete(bucket);
			timersMap.delete(bucket);
		}, ttlSeconds * 1000);
		if (typeof timer.unref === "function") timer.unref();
		timersMap.set(bucket, timer);
	}

	/**
	 * Atomically decrement a named counter (`failNext` or `dropNext`) on a bucket config.
	 *
	 * @param {string} bucket Validated bucket id.
	 * @param {"failNext"|"dropNext"} field Counter field name.
	 * @returns {Promise<boolean>} True if a counter > 0 was consumed.
	 */
	async function consumeCounter(bucket, field) {
		validateBucketId(bucket);
		const cfg = configsMap.get(bucket);
		if (!cfg || cfg[field] <= 0) return false;
		cfg[field] -= 1;
		touchBucket(bucket);
		return true;
	}

	return {
		backend: "memory",

		/**
		 * Prepend a captured request record to a bucket, capped to `maxRequestsPerBucket`.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @param {object} record Captured request record.
		 * @returns {Promise<void>}
		 */
		async pushRequest(bucket, record) {
			validateBucketId(bucket);
			const list = requestsMap.get(bucket) || [];
			list.unshift(record);
			if (list.length > maxRequestsPerBucket) {
				list.length = maxRequestsPerBucket;
			}
			requestsMap.set(bucket, list);
			touchBucket(bucket);
		},

		/**
		 * List captured requests for a bucket (newest first).
		 *
		 * @param {string} bucket Bucket identifier.
		 * @param {number} [limit] Maximum number of records to return.
		 * @returns {Promise<object[]>}
		 */
		async listRequests(bucket, limit = maxRequestsPerBucket) {
			validateBucketId(bucket);
			const list = requestsMap.get(bucket) || [];
			return list.slice(0, clampListLimit(limit, maxRequestsPerBucket));
		},

		/**
		 * Remove all captured requests for a bucket.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @returns {Promise<void>}
		 */
		async clearRequests(bucket) {
			validateBucketId(bucket);
			requestsMap.delete(bucket);
		},

		/**
		 * Retrieve normalized configuration for a bucket.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @returns {Promise<object>}
		 */
		async getConfig(bucket) {
			validateBucketId(bucket);
			return { ...DEFAULT_CONFIG, ...(configsMap.get(bucket) || {}) };
		},

		/**
		 * Save normalized configuration for a bucket.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @param {Record<string, unknown>} cfg Partial or full configuration.
		 * @returns {Promise<object>}
		 */
		async setConfig(bucket, cfg) {
			validateBucketId(bucket);
			const existing = configsMap.get(bucket) || DEFAULT_CONFIG;
			const next = normalizeConfig(cfg, existing);
			configsMap.set(bucket, next);
			touchBucket(bucket);
			return { ...next };
		},

		/**
		 * Atomically decrement `failNext` and return true if a 503 should be emitted.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @returns {Promise<boolean>}
		 */
		async consumeFail(bucket) {
			return consumeCounter(bucket, "failNext");
		},

		/**
		 * Atomically decrement `dropNext` and return true if connection should be dropped.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @returns {Promise<boolean>}
		 */
		async consumeDrop(bucket) {
			return consumeCounter(bucket, "dropNext");
		},
	};
}

/**
 * Create a function that runs a batch of Redis commands via Upstash REST `/pipeline`.
 *
 * @param {object} params Upstash configuration.
 * @param {string} params.url Upstash REST base URL.
 * @param {string} params.token Upstash REST bearer token (sent only in Authorization header).
 * @param {typeof fetch} [params.fetchFn] Fetch implementation.
 * @returns {(commands: Array<Array<string|number>>) => Promise<Array<{ result: unknown, error?: string }>>} Runs the
 *   commands; rejects when Upstash does not answer with a success.
 */
export function createPipeline({ url, token, fetchFn = fetch }) {
	const baseUrl = String(url).replace(/\/+$/, "");
	return async (commands) => {
		const res = await fetchFn(`${baseUrl}/pipeline`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(commands),
		});
		if (!res.ok) {
			throw new Error(`Upstash Redis request failed with HTTP ${res.status}`);
		}
		return res.json();
	};
}

/**
 * Create an Upstash Redis REST-backed store using the `/pipeline` endpoint.
 *
 * @param {object} params Upstash configuration.
 * @param {string} params.url Upstash REST base URL.
 * @param {string} params.token Upstash REST bearer token (sent only in Authorization header).
 * @param {number} [params.maxRequestsPerBucket] Max stored requests per bucket.
 * @param {number} [params.ttlSeconds] Expiration TTL in seconds applied on every write.
 * @param {typeof fetch} [params.fetchFn] Fetch implementation.
 * @returns {object} Store instance implementing the shared storage interface.
 */
export function createUpstashStore({
	url,
	token,
	maxRequestsPerBucket = MAX_REQUESTS_PER_BUCKET,
	ttlSeconds = BUCKET_TTL_SECONDS,
	fetchFn = fetch,
}) {
	const pipeline = createPipeline({ url, token, fetchFn });
	const reqKey = (bucket) => `wh:req:${bucket}`;
	const cfgKey = (bucket) => `wh:cfg:${bucket}`;
	const failKey = (bucket) => `wh:fail:${bucket}`;
	const dropKey = (bucket) => `wh:drop:${bucket}`;

	/**
	 * Atomically decrement a counter key (`wh:fail:<bucket>` or `wh:drop:<bucket>`).
	 *
	 * @param {string} key Redis key.
	 * @returns {Promise<boolean>} True if counter was > 0 before decrement.
	 */
	async function consumeCounterKey(key) {
		const [decrRes] = await pipeline([
			["DECR", key],
			["EXPIRE", key, ttlSeconds],
		]);
		const remaining = Number(decrRes?.result ?? -1);
		if (remaining >= 0) {
			return true;
		}
		await pipeline([
			["SET", key, 0],
			["EXPIRE", key, ttlSeconds],
		]);
		return false;
	}

	return {
		backend: "upstash",

		/**
		 * Prepend a captured request record, cap list with `LTRIM`, and refresh `EXPIRE`.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @param {object} record Captured request record.
		 * @returns {Promise<void>}
		 */
		async pushRequest(bucket, record) {
			validateBucketId(bucket);
			const key = reqKey(bucket);
			await pipeline([
				["LPUSH", key, JSON.stringify(record)],
				["LTRIM", key, 0, maxRequestsPerBucket - 1],
				["EXPIRE", key, ttlSeconds],
			]);
		},

		/**
		 * List captured requests for a bucket (newest first).
		 *
		 * @param {string} bucket Bucket identifier.
		 * @param {number} [limit] Maximum number of records to return.
		 * @returns {Promise<object[]>}
		 */
		async listRequests(bucket, limit = maxRequestsPerBucket) {
			validateBucketId(bucket);
			const cap = clampListLimit(limit, maxRequestsPerBucket);
			const [res] = await pipeline([["LRANGE", reqKey(bucket), 0, cap - 1]]);
			const items = Array.isArray(res?.result) ? res.result : [];
			return items.map((item) => (typeof item === "string" ? JSON.parse(item) : item));
		},

		/**
		 * Delete all captured requests for a bucket.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @returns {Promise<void>}
		 */
		async clearRequests(bucket) {
			validateBucketId(bucket);
			await pipeline([["DEL", reqKey(bucket)]]);
		},

		/**
		 * Retrieve normalized configuration for a bucket.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @returns {Promise<object>}
		 */
		async getConfig(bucket) {
			validateBucketId(bucket);
			const [cfgRes, failRes, dropRes] = await pipeline([
				["GET", cfgKey(bucket)],
				["GET", failKey(bucket)],
				["GET", dropKey(bucket)],
			]);
			const stored = cfgRes?.result ? JSON.parse(cfgRes.result) : {};
			const failNext = Math.max(0, Number(failRes?.result ?? stored.failNext ?? 0) || 0);
			const dropNext = Math.max(0, Number(dropRes?.result ?? stored.dropNext ?? 0) || 0);
			return normalizeConfig({ ...stored, failNext, dropNext });
		},

		/**
		 * Save normalized configuration for a bucket and refresh TTL on all config keys.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @param {Record<string, unknown>} cfg Partial or full configuration.
		 * @returns {Promise<object>}
		 */
		async setConfig(bucket, cfg) {
			validateBucketId(bucket);
			// ponytail: non-atomic getConfig + pipeline SET for failNext/dropNext counters is acceptable for a test lab
			const existing = await this.getConfig(bucket);
			const next = normalizeConfig(cfg, existing);
			await pipeline([
				["SET", cfgKey(bucket), JSON.stringify(next)],
				["EXPIRE", cfgKey(bucket), ttlSeconds],
				["SET", failKey(bucket), next.failNext],
				["EXPIRE", failKey(bucket), ttlSeconds],
				["SET", dropKey(bucket), next.dropNext],
				["EXPIRE", dropKey(bucket), ttlSeconds],
			]);
			return next;
		},

		/**
		 * Atomically decrement `failNext` in Redis.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @returns {Promise<boolean>}
		 */
		async consumeFail(bucket) {
			validateBucketId(bucket);
			return consumeCounterKey(failKey(bucket));
		},

		/**
		 * Atomically decrement `dropNext` in Redis.
		 *
		 * @param {string} bucket Bucket identifier.
		 * @returns {Promise<boolean>}
		 */
		async consumeDrop(bucket) {
			validateBucketId(bucket);
			return consumeCounterKey(dropKey(bucket));
		},
	};
}

let defaultMemoryStore = null;

/**
 * Resolve the active store: Upstash Redis if env vars exist, otherwise shared in-memory Map.
 *
 * @param {Record<string, string | undefined>} [env] Optional environment object (e.g., Worker env).
 * @returns {object} Store instance.
 */
export function getStore(env = {}) {
	const url = env.UPSTASH_REDIS_REST_URL || process.env.UPSTASH_REDIS_REST_URL;
	const token = env.UPSTASH_REDIS_REST_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
	if (url && token) {
		return createUpstashStore({ url, token });
	}
	if (!defaultMemoryStore) {
		defaultMemoryStore = createMemoryStore();
	}
	return defaultMemoryStore;
}
