/**
 * How many real codes the open page may send, and how many it may check. The page is public, each code costs money and
 * a code can be guessed, so the counts are kept in Upstash, which all copies of the function share. They are fixed
 * windows, by the clock.
 */
import { createHash } from "node:crypto";
import { createPipeline } from "../store.js";
import { refusal } from "./practice.js";

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;
/** Each limit: its setting, the call and what it counts, its default and its window. They are checked in this order. */
const LIMITS = [
  { name: "OTP_VISITOR_PER_HOUR", action: "send_code", kind: "visitor", most: 10, seconds: HOUR },
  { name: "OTP_PHONE_PER_HOUR", action: "send_code", kind: "phone", most: 3, seconds: HOUR },
  { name: "OTP_TOTAL_PER_DAY", action: "send_code", kind: "total", most: 100, seconds: DAY },
  { name: "OTP_VISITOR_CHECKS_PER_HOUR", action: "verify_code", kind: "visitor", most: 30, seconds: HOUR },
  { name: "OTP_PHONE_CHECKS_PER_HOUR", action: "verify_code", kind: "phone", most: 10, seconds: HOUR },
];

/** Read the limits as `{limits}`, or `{problem}` that names the setting to correct. */
export function readLimits(env) {
  const missing = ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"].filter((name) => !(env[name] ?? "").trim());
  if (missing.length) return { problem: `Connect Upstash first: set ${missing.join(", ")} in Vercel, then redeploy.` };
  const rules = LIMITS.map((limit) => ({ ...limit, most: Number((env[limit.name] ?? "").trim() || limit.most) }));
  const wrong = rules.find(({ most }) => !Number.isInteger(most) || most < 1);
  if (wrong) return { problem: `${wrong.name} must be a whole number, 1 or more.` };
  return { limits: { rules, url: env.UPSTASH_REDIS_REST_URL.trim(), token: env.UPSTASH_REDIS_REST_TOKEN.trim() } };
}

/** The limits on sends, for the page to show: `{phone, visitor, total}`. */
export function sendLimits({ rules }) {
  return Object.fromEntries(rules.filter(({ action }) => action === "send_code").map(({ kind, most }) => [kind, most]));
}

/**
 * Count one "send_code" or "verify_code". Resolves to a refusal if it goes over a limit, or if it can't be counted;
 * else to null. It stops at the first limit reached, so that one visitor can't use up the day for everyone.
 */
export async function countCall({ rules, url, token }, action, { visitor, phone }) {
  const pipeline = createPipeline({ url, token });
  const counted = { visitor, phone, total: "all" };
  const now = Math.floor(Date.now() / 1000);
  try {
    for (const { kind, most, seconds } of rules.filter((rule) => rule.action === action)) {
      const key = keyOf(action, kind, counted[kind], Math.floor(now / seconds));
      const [{ result }] = await pipeline([["INCR", key], ["EXPIRE", key, seconds]]);
      if (!Number.isInteger(result)) throw new TypeError("no count");
      if (result > most) {
        const what = action === "send_code" ? "codes" : "tries";
        return refusal(429, "CODE_LIMITED", `Too many ${what} for now. Try again in ${waitText(seconds - (now % seconds))}.`);
      }
    }
    return null;
  } catch {
    return refusal(503, "LIMITS_UNAVAILABLE", "The page can't keep count right now, so it sends and checks no codes.");
  }
}

/** A wait in words, rounded up: "1 minute", "23 minutes", "5 hours". */
export function waitText(seconds) {
  const [count, unit] = seconds > HOUR ? [Math.ceil(seconds / HOUR), "hour"] : [Math.ceil(seconds / MINUTE), "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** The Redis key of one count in one window. It doesn't show the number or the address. */
function keyOf(action, kind, value, window) {
  const hidden = createHash("sha256").update(String(value)).digest("hex").slice(0, 32);
  return `otp:${action}:${kind}:${hidden}:${window}`;
}
