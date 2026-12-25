import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createFakeAuth } from "./fake_auth.js";
import { waitText } from "./limits.js";
import worker from "../worker.js";
import vercel from "../api/[...path].js";

const PHONE = "+919876543210";
const CODE = "135790"; // not the practice code, so a practice answer can't pass for a real one
const PRACTICE = "246810";
const PASSWORD = "a-long-test-password";
const AUTH = "https://auth.example.com";
const SETTINGS = {
  OTP_AUTH_URL: AUTH,
  OTP_AUTH_API_KEY: "test-key-abc",
  OTP_AUTH_API_SECRET: "test-secret-xyz",
  OTP_ALLOWED_PHONES: "+91 98765-43210, +919876540429",
  OTP_PAGE_PASSWORD: PASSWORD,
};
const REDIS = "https://redis.example.com";
const OPEN = { OTP_OPEN_TO_ALL: "yes", UPSTASH_REDIS_REST_URL: REDIS, UPSTASH_REDIS_REST_TOKEN: "redis-token" };
const realFetch = globalThis.fetch;
let auth;
let calls;
let counts;

/** Answer calls to AUTH with a fake auth on this computer. No other address is ever called. */
beforeEach(async () => {
  calls = [];
  counts = new Map();
  auth = createFakeAuth({ code: CODE, apiKey: SETTINGS.OTP_AUTH_API_KEY, apiSecret: SETTINGS.OTP_AUTH_API_SECRET });
  await new Promise((done) => auth.listen(0, "127.0.0.1", done));
  globalThis.fetch = async (url, init) => {
    if (new URL(url).origin === REDIS) return countInRedis(init);
    calls.push({ url: String(url), init });
    assert.equal(new URL(url).origin, AUTH);
    return realFetch(`http://127.0.0.1:${auth.address().port}${new URL(url).pathname}`, init);
  };
  Object.assign(process.env, SETTINGS);
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const name of Object.keys({ ...SETTINGS, ...OPEN, ...LIMITS })) delete process.env[name];
  auth.closeAllConnections();
  await new Promise((done) => auth.close(done));
});

/** Upstash's REST pipeline, as far as the limits need it: INCR and EXPIRE. */
async function countInRedis(init) {
  assert.equal(init.headers.Authorization, "Bearer redis-token");
  const results = JSON.parse(init.body).map(([command, key]) => {
    if (command === "INCR") counts.set(key, (counts.get(key) ?? 0) + 1);
    return { result: command === "INCR" ? counts.get(key) : 1 };
  });
  return Response.json(results);
}

/** Open the page to everyone: no password and no list of numbers. */
function openToAll(changes = {}) {
  for (const name of ["OTP_ALLOWED_PHONES", "OTP_PAGE_PASSWORD"]) delete process.env[name];
  Object.assign(process.env, OPEN, changes);
}

/** Call the Vercel copy. */
async function ask(action, body, method = "POST", visitor = "203.0.113.7") {
  const res = { setHeader() {}, end(text) { this.text = text; } };
  await vercel({ method, url: `/api/otp/${action}`, headers: { "x-forwarded-host": "lab.vercel.app", "x-forwarded-for": visitor }, body }, res);
  return { status: res.statusCode, json: JSON.parse(res.text), text: res.text };
}

const LIMITS = {
  OTP_PHONE_PER_HOUR: "2",
  OTP_VISITOR_PER_HOUR: "3",
  OTP_TOTAL_PER_DAY: "4",
  OTP_PHONE_CHECKS_PER_HOUR: "2",
  OTP_VISITOR_CHECKS_PER_HOUR: "3",
};
const real = (fields = {}) => ({ phone: PHONE, channel: "whatsapp", password: PASSWORD, ...fields });

test("with the password, a real code is sent and works once", async () => {
  const sent = await ask("send", real());
  assert.deepEqual([sent.status, sent.json.success], [200, true]);
  assert.equal(calls[0].url, `${AUTH}/api/method/auth.api.v1.codes.send_code`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { phone: PHONE, channel: "whatsapp" });
  const practice = await ask("verify", real({ code: PRACTICE }));
  assert.deepEqual([practice.status, practice.json.error_code], [401, "CODE_INVALID"]);
  const right = await ask("verify", real({ code: CODE }));
  assert.deepEqual([right.status, right.json.verified], [200, true]);
  assert.equal((await ask("verify", real({ code: CODE }))).status, 401);
});

test("without a password, codes are practice codes and auth is never called", async () => {
  for (const password of [undefined, "", "  "]) {
    assert.equal((await ask("send", real({ password }))).status, 200);
    assert.equal((await ask("verify", real({ password, code: PRACTICE }))).status, 200);
  }
  assert.equal(calls.length, 0);
});

test("a wrong password is refused, and auth is never called", async () => {
  for (const password of ["wrong", PASSWORD.slice(0, -1), `${PASSWORD}x`, PASSWORD.toUpperCase(), "पासवर्ड🔑", 1, true, {}, [PASSWORD]]) {
    for (const action of ["send", "verify"]) {
      const refused = await ask(action, real({ password, code: PRACTICE }));
      assert.deepEqual([refused.status, refused.json.error_code], [401, "PASSWORD_WRONG"], JSON.stringify(password));
    }
  }
  assert.equal(calls.length, 0);
});

test("only a listed number gets a real code", async () => {
  for (const action of ["send", "verify"]) {
    const refused = await ask(action, real({ phone: "+919876543211", code: CODE }));
    assert.deepEqual([refused.status, refused.json.error_code], [403, "PHONE_NOT_ALLOWED"]);
  }
  assert.equal((await ask("send", real({ phone: "98765 43210" }))).json.error_code, "PHONE_INVALID");
  assert.equal((await ask("send", real({ channel: undefined }))).json.error_code, "BAD_REQUEST");
  assert.equal(calls.length, 0);
  assert.equal((await ask("send", real({ phone: "+91 (98765) 43210" }))).status, 200);
});

test("auth's refusals pass through", async () => {
  const limited = await ask("send", real({ phone: "+919876540429" }));
  assert.deepEqual([limited.status, limited.json.error_code], [429, "CODE_LIMITED"]);
  assert.equal(calls.length, 1);
});

test("an auth that fails, redirects or refuses the key is reported, and the key is not sent on", async () => {
  const answers = [
    () => Promise.reject(new TypeError("fetch failed")),
    () => new Response("", { status: 302, headers: { location: "https://elsewhere.example.com" } }),
    () => new Response("<html>", { status: 200 }),
    () => Response.json({ exc_type: "AuthenticationError" }, { status: 401 }),
  ];
  for (const answer of answers) {
    let options;
    globalThis.fetch = async (_url, init) => ((options = init), answer());
    const failed = await ask("send", real());
    assert.deepEqual([failed.status, failed.json.error_code], [502, "AUTH_UNREACHABLE"]);
    assert.equal(options.redirect, "manual");
  }
});

test("the status names the auth, and no answer gives a secret away", async () => {
  const status = await ask("status", undefined, "GET");
  assert.deepEqual(status.json, { mode: "practice", practice_code: PRACTICE, real_codes: "auth.example.com" });
  const answers = [status, await ask("send", real()), await ask("send", real({ password: "wrong" }))];
  for (const { text } of answers) {
    for (const hidden of [SETTINGS.OTP_AUTH_API_KEY, SETTINGS.OTP_AUTH_API_SECRET, PASSWORD, PHONE]) {
      assert.ok(!text.includes(hidden), hidden);
    }
  }
});

test("a missing or bad setting turns real codes off, and the status names it", async () => {
  const bad = [
    ...Object.keys(SETTINGS).map((name) => [name, " "]),
    ["OTP_AUTH_URL", "http://auth.example.com"],
    ["OTP_AUTH_URL", "https://user:pass@auth.example.com"],
    ["OTP_AUTH_URL", "auth.example.com"],
    ["OTP_ALLOWED_PHONES", "9876543210"],
    ["OTP_ALLOWED_PHONES", ","],
    ["OTP_PAGE_PASSWORD", "x".repeat(15)],
  ];
  for (const [name, value] of bad) {
    Object.assign(process.env, SETTINGS, { [name]: value });
    const { json } = await ask("status", undefined, "GET");
    assert.deepEqual([json.mode, json.real_codes], ["practice", undefined], `${name}=${value}`);
    assert.match(json.real_codes_off, new RegExp(name));
    const refused = await ask("send", real());
    assert.deepEqual([refused.status, refused.json.error_code], [403, "REAL_CODES_OFF"], `${name}=${value}`);
    assert.equal((await ask("send", real({ password: "" }))).status, 200);
  }
  Object.assign(process.env, SETTINGS, { OTP_PAGE_PASSWORD: "x".repeat(16) });
  assert.equal((await ask("status", undefined, "GET")).json.real_codes, "auth.example.com");
  assert.equal(calls.length, 0);
});

test("with no settings at all, the status says nothing about real codes", async () => {
  for (const name of Object.keys(SETTINGS)) delete process.env[name];
  assert.deepEqual((await ask("status", undefined, "GET")).json, { mode: "practice", practice_code: PRACTICE });
});

test("unknown routes and broken bodies are refused", async () => {
  assert.equal((await ask("nope", real())).status, 404);
  assert.equal((await ask("send", undefined, "GET")).status, 404);
  for (const body of ["{", "null", "[]", undefined]) assert.equal((await ask("send", body)).status, 400, String(body));
  assert.equal(calls.length, 0);
});

test("the Cloudflare copy has practice codes only, whatever its settings say", async () => {
  const send = (path, init) => worker.fetch(new Request(`https://lab.workers.dev/api/otp/${path}`, init), SETTINGS);
  assert.deepEqual(await (await send("status")).json(), { mode: "practice", practice_code: PRACTICE });
  await send("send", { method: "POST", body: JSON.stringify(real()) });
  assert.equal(calls.length, 0);
});

const anyone = (last = "10", fields = {}) => ({ phone: `+9198765433${last}`, channel: "whatsapp", ...fields });
const errorOf = async (...args) => (await ask(...args)).json.error_code;

test("open to all: any number gets a real code, with no password", async () => {
  openToAll();
  assert.deepEqual((await ask("status", undefined, "GET")).json, {
    mode: "real",
    auth: "auth.example.com",
    limits: { phone: 3, visitor: 10, total: 100 },
  });
  assert.equal((await ask("send", anyone())).status, 200);
  assert.equal((await ask("verify", anyone("10", { code: PRACTICE }))).json.error_code, "CODE_INVALID");
  assert.equal((await ask("verify", anyone("10", { code: CODE }))).json.verified, true);
  assert.equal(calls.length, 3);
});

test("open to all: each limit holds at its number, and no number is kept in Redis", async () => {
  openToAll(LIMITS);
  assert.deepEqual([await errorOf("send", anyone("11")), await errorOf("send", anyone("11"))], [undefined, undefined]);
  assert.equal(await errorOf("send", anyone("11")), "CODE_LIMITED"); // the number's third
  assert.equal(await errorOf("send", anyone("12")), "CODE_LIMITED"); // the visitor's fourth
  assert.equal(await errorOf("send", anyone("12"), "POST", "203.0.113.8"), undefined);
  assert.equal(await errorOf("send", anyone("13"), "POST", "203.0.113.8"), undefined);
  assert.equal(await errorOf("send", anyone("14"), "POST", "203.0.113.9"), "CODE_LIMITED"); // the day's fifth
  assert.equal(calls.length, 4);
  assert.ok(!JSON.stringify([...counts.keys()]).includes("98765433"));
});

test("open to all: two sends at once can't both take the last place", async () => {
  openToAll({ ...LIMITS, OTP_PHONE_PER_HOUR: "1" });
  const both = await Promise.all([errorOf("send", anyone()), errorOf("send", anyone())]);
  assert.deepEqual(both.sort(), ["CODE_LIMITED", undefined]);
});

test("open to all: checks are limited too, apart from sends", async () => {
  openToAll({ ...LIMITS, OTP_PHONE_PER_HOUR: "9", OTP_VISITOR_PER_HOUR: "9" });
  const guess = (last, visitor) => errorOf("verify", anyone(last, { code: "000000" }), "POST", visitor);
  assert.deepEqual([await guess("11"), await guess("11"), await guess("11")], ["CODE_INVALID", "CODE_INVALID", "CODE_LIMITED"]);
  assert.equal(await guess("12"), "CODE_LIMITED"); // the visitor's fourth
  assert.equal(await guess("12", "203.0.113.8"), "CODE_INVALID");
  assert.equal(calls.length, 3);
  assert.equal(await errorOf("send", anyone("11")), undefined);
});

test("open to all: a limit says when to try again", async () => {
  openToAll({ ...LIMITS, OTP_PHONE_PER_HOUR: "1" });
  await ask("send", anyone());
  const { json } = await ask("send", anyone());
  assert.match(json.message, /^Too many codes for now\. Try again in (1 minute|[1-9]\d? minutes)\.$/);
  assert.equal(waitText(1), "1 minute");
  assert.equal(waitText(61), "2 minutes");
  assert.equal(waitText(3600), "60 minutes");
  assert.equal(waitText(3601), "2 hours");
  assert.equal(waitText(86400), "24 hours");
});

test("the reply says which channel took the code", async () => {
  assert.equal((await ask("send", real({ password: "" }))).json.channel, "whatsapp");
  assert.equal((await ask("send", real({ channel: "sms" }))).json.channel, "sms");
});

test("open to all: if the counts can't be kept, nothing is sent", async () => {
  openToAll();
  const answer = globalThis.fetch;
  for (const broken of [() => Promise.reject(new TypeError("down")), () => new Response("", { status: 500 }), () => Response.json([{ error: "ERR" }])]) {
    globalThis.fetch = async (url, init) => (new URL(url).origin === REDIS ? broken() : answer(url, init));
    const refused = await ask("send", anyone());
    assert.deepEqual([refused.status, refused.json.error_code], [503, "LIMITS_UNAVAILABLE"]);
  }
  assert.equal(calls.length, 0);
});

test("open to all: a missing or bad setting keeps the page on practice codes", async () => {
  for (const [name, value] of [
    ["OTP_AUTH_URL", ""],
    ["OTP_AUTH_API_KEY", " "],
    ["OTP_AUTH_API_SECRET", ""],
    ["UPSTASH_REDIS_REST_URL", ""],
    ["UPSTASH_REDIS_REST_TOKEN", ""],
    ["OTP_PHONE_PER_HOUR", "0"],
    ["OTP_TOTAL_PER_DAY", "many"],
    ["OTP_VISITOR_PER_HOUR", "-1"],
    ["OTP_PHONE_CHECKS_PER_HOUR", "1.5"],
  ]) {
    Object.assign(process.env, SETTINGS);
    for (const limit of Object.keys(LIMITS)) delete process.env[limit];
    openToAll({ [name]: value });
    const { json } = await ask("status", undefined, "GET");
    assert.equal(json.mode, "practice", `${name}=${value}`);
    assert.match(json.real_codes_off, new RegExp(name));
    assert.equal((await ask("verify", anyone("10", { code: PRACTICE }))).status, 200);
  }
  assert.equal(calls.length, 0);
});

test("only OTP_OPEN_TO_ALL=yes opens the page", async () => {
  for (const value of ["", "no", "0", "true", "1"]) {
    Object.assign(process.env, SETTINGS, OPEN, { OTP_OPEN_TO_ALL: value });
    assert.equal((await ask("status", undefined, "GET")).json.mode, "practice", value);
    assert.equal((await ask("send", anyone())).status, 200);
  }
  assert.equal(calls.length, 0);
});
