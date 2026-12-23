import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createFakeAuth } from "./fake_auth.js";
import { createLabServer, otpSettings } from "../server.js";
import { readConfig } from "./server.js";
import worker from "../worker.js";
import vercel from "../api/[...path].js";

const PHONE = "+919876543210";
const CODE = "246810";
const KEY = "test-key-abc";
const SECRET = "test-secret-xyz";
const ENV = { AUTH_URL: "http://auth.localhost:8002", AUTH_API_KEY: KEY, AUTH_API_SECRET: SECRET };

let open = [];
let printed = [];
const consoleMethods = ["log", "info", "warn", "error"];
const originals = {};

beforeEach(() => {
  printed = [];
  for (const name of consoleMethods) {
    originals[name] = console[name];
    console[name] = (...args) => printed.push(args.map(String).join(" "));
  }
});

afterEach(async () => {
  Object.assign(console, originals);
  for (const server of open) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  open = [];
});

/** Listen on a free local port and return it; the server is closed after the test. */
async function listen(server) {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  open.push(server);
  return server.address().port;
}

/** The lab in front of `auth` (a fake auth unless given), with the numbers it may use. */
async function start({ auth, allowedPhones = [PHONE], timeoutMs = 2000 } = {}) {
  const requests = [];
  const upstream = auth ?? createFakeAuth({ code: CODE, apiKey: KEY, apiSecret: SECRET });
  upstream.prependListener("request", (request) => requests.push(request.url));
  const authPort = await listen(upstream);
  const config = {
    mode: "real",
    authUrl: new URL(`http://auth.localhost:${authPort}`),
    apiKey: KEY,
    apiSecret: SECRET,
    allowedPhones: allowedPhones && new Set(allowedPhones),
    timeoutMs,
  };
  const port = await listen(createLabServer(config));
  return { port, requests, upstream };
}

/** Send one request to the site; an object body goes as JSON. */
function call(port, path, body, { method = "POST", headers = {} } = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: { host: `localhost:${port}`, "content-type": "application/json", ...headers },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (part) => (text += part));
        response.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // the page is HTML
          }
          resolve({ status: response.statusCode, text, json });
        });
      },
    );
    request.on("error", reject);
    request.end(method === "GET" ? undefined : payload);
  });
}

test("the right code signs in, and only once", async () => {
  const { port } = await start();
  const sent = await call(port, "/api/otp/send", { phone: PHONE, channel: "whatsapp" });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.success, true);
  const body = { phone: PHONE, code: CODE, channel: "whatsapp" };
  const first = await call(port, "/api/otp/verify", body);
  assert.deepEqual([first.status, first.json.verified], [200, true]);
  const again = await call(port, "/api/otp/verify", body);
  assert.deepEqual([again.status, again.json.error_code], [401, "CODE_INVALID"]);
});

test("the channel reaches auth", async () => {
  for (const channel of ["whatsapp", "sms"]) {
    const { port, upstream } = await start();
    await call(port, "/api/otp/send", { phone: PHONE, channel });
    assert.equal(upstream.sent.at(-1).channel, channel);
    const other = channel === "sms" ? "whatsapp" : "sms";
    const crossed = await call(port, "/api/otp/verify", { phone: PHONE, code: CODE, channel: other });
    assert.equal(crossed.status, 401);
  }
  const { port } = await start();
  const unknown = await call(port, "/api/otp/send", { phone: PHONE, channel: "email" });
  assert.deepEqual([unknown.status, unknown.json.error_code], [400, "CHANNEL_INVALID"]);
});

test("auth's refusals pass through", async () => {
  const limited = "+919876540429";
  const down = "+919876540503";
  const { port } = await start({ allowedPhones: [PHONE, limited, down] });
  for (const [phone, status, code] of [
    [limited, 429, "CODE_LIMITED"],
    [down, 503, "CODE_PROVIDER_UNAVAILABLE"],
  ]) {
    const refused = await call(port, "/api/otp/send", { phone, channel: "sms" });
    assert.deepEqual([refused.status, refused.json.error_code], [status, code]);
    assert.ok(refused.json.message);
  }
  await call(port, "/api/otp/send", { phone: PHONE, channel: "sms" });
  const wrong = await call(port, "/api/otp/verify", { phone: PHONE, code: "000000", channel: "sms" });
  assert.deepEqual([wrong.status, wrong.json.error_code], [401, "CODE_INVALID"]);
});

test("numbers that are not E.164 never reach auth", async () => {
  const { port, requests } = await start();
  // auth strips \x1c as spacing and JavaScript doesn't: such a number must not slip past the list
  for (const phone of ["98765 43210", "", "abc", "+0123456789", "+91\x1c9812345678"]) {
    const refused = await call(port, "/api/otp/send", { phone, channel: "sms" });
    assert.deepEqual([refused.status, refused.json.error_code], [400, "PHONE_INVALID"], JSON.stringify(phone));
  }
  assert.equal(requests.length, 0);
});

test("numbers not in ALLOWED_PHONES are refused", async () => {
  for (const allowedPhones of [[PHONE], []]) {
    const { port, requests } = await start({ allowedPhones });
    for (const path of ["/api/otp/send", "/api/otp/verify"]) {
      const refused = await call(port, path, { phone: "+919812345678", code: CODE, channel: "sms" });
      assert.deepEqual([refused.status, refused.json.error_code], [403, "PHONE_NOT_ALLOWED"]);
    }
    assert.equal(requests.length, 0);
  }
});

test("spaces and dashes don't defeat the list", async () => {
  const { port } = await start();
  const sent = await call(port, "/api/otp/send", { phone: "+91 (98765)-43210", channel: "sms" });
  assert.equal(sent.status, 200);
});

test("auth stopped, slow, or answering something else", async () => {
  const answers = {
    html: (response) => response.end("<html>Not Found</html>"),
    slow: () => {},
    "slow in the middle": (response) => response.writeHead(200).write("{"),
    "no message object": (response) => response.writeHead(403).end('{"exc_type":"PermissionError"}'),
    "dropped connection": (response) => response.destroy(),
  };
  for (const [name, answer] of Object.entries(answers)) {
    const auth = http.createServer((_request, response) => answer(response));
    const { port } = await start({ auth, timeoutMs: 100 });
    for (let i = 0; i < 2; i++) {
      const failed = await call(port, "/api/otp/send", { phone: PHONE, channel: "sms" });
      assert.deepEqual([failed.status, failed.json.error_code], [502, "AUTH_UNREACHABLE"], name);
      // a slow auth may have sent the code already: the person must be told
      assert.equal(/may still arrive/.test(failed.json.message), name.startsWith("slow"), name);
    }
  }
  const { port, upstream } = await start();
  open = open.filter((server) => server !== upstream);
  upstream.closeAllConnections();
  await new Promise((done) => upstream.close(done));
  const stopped = await call(port, "/api/otp/send", { phone: PHONE, channel: "sms" });
  assert.equal(stopped.json.error_code, "AUTH_UNREACHABLE");
  assert.equal((await call(port, "/otp.html", undefined, { method: "GET" })).status, 200);
});

test("another website can't send", async () => {
  const { port, requests } = await start();
  for (const headers of [
    { origin: "https://example.com" },
    { origin: "null" },
    { origin: "http://localhost:1" },
    { host: "example.com" },
    { host: "localhost.example.com" },
    { host: "lab.ngrok-free.app", origin: "https://lab.ngrok-free.app" },
    { "x-forwarded-for": "203.0.113.7" }, // a tunnel that rewrites Host
    { "content-type": "text/plain" },
    { "content-type": "application/x-www-form-urlencoded" },
  ]) {
    const refused = await call(port, "/api/otp/send", { phone: PHONE, channel: "sms" }, { headers });
    assert.equal(refused.status, 403, JSON.stringify(headers));
  }
  assert.equal(requests.length, 0);
  const own = await call(port, "/api/otp/send", { phone: PHONE, channel: "sms" }, { headers: { origin: `http://localhost:${port}` } });
  assert.equal(own.status, 200);
});

test("bad bodies are refused", async () => {
  const { port, requests } = await start();
  for (const body of [
    "",
    "{",
    "[]",
    "null",
    '"text"',
    JSON.stringify({ phone: 919876543210, channel: "sms" }),
    JSON.stringify({ phone: PHONE, channel: { a: 1 } }),
    JSON.stringify({ phone: PHONE, channel: "sms", pad: "x".repeat(5000) }),
  ]) {
    const refused = await call(port, "/api/otp/send", body);
    assert.deepEqual([refused.status, refused.json.error_code], [400, "BAD_REQUEST"], body.slice(0, 60));
  }
  const noCode = await call(port, "/api/otp/verify", { phone: PHONE, channel: "sms" });
  assert.equal(noCode.json.error_code, "BAD_REQUEST");
  assert.equal(requests.length, 0);
});

test("only a post sends, and files outside public/ stay private", async () => {
  const { port, requests } = await start();
  for (const [path, method] of [["/api/otp/send", "GET"], ["/api/otp/verify", "PUT"], ["/api/otp/nope", "POST"], ["/api/otp/", "POST"], ["/api/otp/status", "POST"]]) {
    assert.equal((await call(port, path, {}, { method })).status, 404, `${method} ${path}`);
  }
  for (const path of ["/.env", "/../otp_login_check/.env", "/%2e%2e/otp_login_check/.env", "/otp_login_check/.env"]) {
    const refused = await call(port, path, undefined, { method: "GET" });
    assert.ok([403, 404].includes(refused.status), path);
  }
  assert.equal(requests.length, 0);
});

test("the page learns the mode and the auth, and nothing else", async () => {
  const { port, upstream } = await start();
  const status = await call(port, "/api/otp/status", undefined, { method: "GET" });
  assert.deepEqual([status.status, status.json], [200, { mode: "real", auth: `auth.localhost:${upstream.address().port}` }]);
  const away = await call(port, "/api/otp/status", undefined, { method: "GET", headers: { host: "lab.ngrok-free.app" } });
  assert.deepEqual([away.status, away.json.error_code], [403, "FORBIDDEN"]);
});

test("no other site can put the page in a frame", async () => {
  const { port } = await start();
  for (const path of ["/otp.html", "/OTP.html", "/otp.html?x=1"]) {
    const headers = await new Promise((done) => http.get({ host: "127.0.0.1", port, path }, (r) => done(r.resume().headers)));
    assert.equal(headers["x-frame-options"], "DENY", path);
  }
});

test("practice codes unless real ones are asked for, and those on this computer only", async () => {
  const practice = await otpSettings([], {});
  open.push(practice.config.auth);
  assert.deepEqual([practice.config.mode, practice.port, practice.host], ["practice", 4321, undefined]);
  const port = await listen(createLabServer(practice.config));
  const { json } = await call(port, "/api/otp/status", undefined, { method: "GET" });
  assert.equal(json.mode, "practice");
  const body = { phone: "+447911123456", channel: "sms" };
  assert.equal((await call(port, "/api/otp/send", body)).status, 200);
  assert.equal((await call(port, "/api/otp/verify", { ...body, code: json.practice_code })).json.verified, true);

  const real = await otpSettings(["--real-codes"], { ...ENV, ALLOWED_PHONES: PHONE });
  assert.deepEqual([real.config.mode, real.port, real.host], ["real", 8012, "127.0.0.1"]);
  await assert.rejects(otpSettings(["--real-codes"], {}), /AUTH_URL/);
});

test("a request that can't be read doesn't stop the lab", async () => {
  const { port } = await start();
  assert.equal((await call(port, "/", undefined, { method: "GET", headers: { host: "a b" } })).status, 400);
  assert.equal((await call(port, "/", undefined, { method: "GET" })).status, 200);
});

test("the fake auth refuses a body it can't read, and goes on", async () => {
  const port = await listen(createFakeAuth({ code: CODE, apiKey: KEY, apiSecret: SECRET }));
  const headers = { authorization: `token ${KEY}:${SECRET}` };
  const path = "/api/method/auth.api.v1.codes.send_code";
  for (const body of ["{", "null", "", "[]", '{"phone":1}']) {
    assert.equal((await call(port, path, body, { headers })).status, 400, body);
  }
  assert.equal((await call(port, path, { phone: PHONE }, { headers })).status, 200);
});

test("readConfig reads and refuses", () => {
  const config = readConfig({ ...ENV, ALLOWED_PHONES: "+91 98765-43210, +447911123456 ," });
  assert.deepEqual([...config.allowedPhones], [PHONE, "+447911123456"]);
  assert.equal(config.port, 8012);
  assert.equal(readConfig(ENV).allowedPhones.size, 0);
  for (const name of Object.keys(ENV)) {
    assert.throws(() => readConfig({ ...ENV, [name]: " " }), new RegExp(name));
  }
  for (const url of [
    "https://msuite-client-prod.frappe.cloud",
    "http://localhost.example.com",
    "http://localhost@example.com",
    "http://user:pass@localhost",
    "http://10.0.0.5:8002",
    "file://localhost/etc",
    "localhost:8002",
  ]) {
    assert.throws(() => readConfig({ ...ENV, AUTH_URL: url }), /AUTH_URL/, url);
  }
  assert.throws(() => readConfig({ ...ENV, ALLOWED_PHONES: "9876543210" }), /ALLOWED_PHONES/);
  for (const port of ["abc", "0", "70000"]) {
    assert.throws(() => readConfig({ ...ENV, PORT: port }), /PORT/);
  }
});

test("the key, the secret and the code stay on the server", async () => {
  const { port } = await start();
  const answers = [await call(port, "/otp.html", undefined, { method: "GET" })];
  answers.push(await call(port, "/api/otp/status", undefined, { method: "GET" }));
  answers.push(await call(port, "/api/otp/send", { phone: PHONE, channel: "sms" }));
  answers.push(await call(port, "/api/otp/verify", { phone: PHONE, code: "111111", channel: "sms" }));
  const wrongKey = await start({ auth: createFakeAuth({ code: CODE, apiKey: "other", apiSecret: "other" }) });
  answers.push(await call(wrongKey.port, "/api/otp/send", { phone: PHONE, channel: "sms" }));
  assert.equal(answers.at(-1).json.error_code, "AUTH_UNREACHABLE");
  const seen = answers.map((answer) => answer.text).join("\n") + printed.join("\n");
  for (const hidden of [KEY, SECRET, CODE, "111111", PHONE]) {
    assert.ok(!seen.includes(hidden), hidden);
  }
});

/** Call a hosted copy as its platform does. Each returns the status and the JSON. */
const hosted = {
  vercel: async (path, body, method = "POST") => {
    const res = { headers: {}, setHeader(name, value) { this.headers[name] = value; }, end(text) { this.text = text; } };
    const headers = { "x-forwarded-host": "lab.vercel.app", "x-forwarded-for": "203.0.113.7", "content-type": "application/json" };
    await vercel({ method, url: path, headers, body }, res);
    return { status: res.statusCode, json: JSON.parse(res.text) };
  },
  cloudflare: async (path, body, method = "POST") => {
    const init = method === "GET" ? { method } : { method, body: JSON.stringify(body) };
    const response = await worker.fetch(new Request(`https://lab.workers.dev${path}`, init), {});
    return { status: response.status, json: await response.json() };
  },
};

for (const [name, ask] of Object.entries(hosted)) {
  test(`${name}: practice codes only, whatever the settings say`, async () => {
    Object.assign(process.env, { AUTH_URL: ENV.AUTH_URL, AUTH_API_KEY: KEY, AUTH_API_SECRET: SECRET });
    try {
      const status = await ask("/api/otp/status", undefined, "GET");
      assert.deepEqual([status.status, status.json], [200, { mode: "practice", practice_code: CODE }]);
      const sent = await ask("/api/otp/send", { phone: "+91 (98765)-43210", channel: "whatsapp" });
      assert.deepEqual([sent.status, sent.json.success], [200, true]);
      assert.ok(!JSON.stringify(sent.json).includes("9876543210"));
      // no memory: the next call can reach another copy of the function
      const right = await ask("/api/otp/verify", { phone: PHONE, channel: "whatsapp", code: CODE });
      assert.deepEqual([right.status, right.json.verified], [200, true]);
      for (const [path, body, code, error] of [
        ["verify", { phone: PHONE, channel: "sms", code: "000000" }, 401, "CODE_INVALID"],
        ["verify", { phone: PHONE, channel: "sms" }, 400, "BAD_REQUEST"],
        ["send", { phone: "98765 43210", channel: "sms" }, 400, "PHONE_INVALID"],
        ["send", { phone: "+919876540429", channel: "sms" }, 429, "CODE_LIMITED"],
        ["send", { phone: "+919876540503", channel: "sms" }, 503, "CODE_PROVIDER_UNAVAILABLE"],
        ["send", { phone: PHONE, channel: "email" }, 400, "CHANNEL_INVALID"],
        ["send", { phone: 919876543210, channel: "sms" }, 400, "BAD_REQUEST"],
        ["send", {}, 400, "BAD_REQUEST"],
      ]) {
        const refused = await ask(`/api/otp/${path}`, body);
        assert.deepEqual([refused.status, refused.json.error_code], [code, error], JSON.stringify(body));
        assert.ok(refused.json.message);
      }
      assert.equal((await ask("/api/otp/send", undefined, "GET")).status, 404);
      assert.equal((await ask("/api/otp/nope", {})).status, 404);
    } finally {
      for (const key of Object.keys(ENV)) delete process.env[key];
    }
  });
}
