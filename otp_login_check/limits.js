/**
 * How many real codes the open page may send. The page is public and each code costs money, so the counts are kept in
 * Upstash, which all copies of the function share. They are fixed windows, by the clock.
 */
import { createHash } from "node:crypto";
import { createPipeline } from "../store.js";
import { refusal } from "./practice.js";

const HOUR = 3600;
const DAY = 86400;
/** Each limit: its setting, what it counts, its default and its window. They are checked in this order. */
const LIMITS = [
  { name: "OTP_VISITOR_PER_HOUR", kind: "visitor", most: 10, seconds: HOUR },
  { name: "OTP_PHONE_PER_HOUR", kind: "phone", most: 3, seconds: HOUR },
  { name: "OTP_TOTAL_PER_DAY", kind: "total", most: 100, seconds: DAY },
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

/**
 * Count a send. Resolves to a refusal if it goes over a limit, or if it can't be counted; else to null. It stops at the
 * first limit reached, so that one visitor can't use up the day for everyone.
 */
export async function countSend({ rules, url, token }, { visitor, phone }) {
  const pipeline = createPipeline({ url, token });
  const counted = { visitor, phone, total: "all" };
  try {
    for (const { kind, most, seconds } of rules) {
      const key = keyOf(kind, counted[kind], seconds);
      const [{ result }] = await pipeline([["INCR", key], ["EXPIRE", key, seconds]]);
      if (!Number.isInteger(result)) throw new TypeError("no count");
      if (result > most) return refusal(429, "CODE_LIMITED", "Too many codes for now. Try again later.");
    }
    return null;
  } catch {
    return refusal(503, "LIMITS_UNAVAILABLE", "The page can't count codes right now, so it sends none.");
  }
}

/** The Redis key of one count in the current window. It doesn't show the number or the address. */
function keyOf(kind, value, seconds) {
  const hidden = createHash("sha256").update(String(value)).digest("hex").slice(0, 32);
  return `otp:${kind}:${hidden}:${Math.floor(Date.now() / 1000 / seconds)}`;
}
