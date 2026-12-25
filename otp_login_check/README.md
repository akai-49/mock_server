# OTP codes

The **OTP codes** page of the test lab signs a person in with a one-time code from the `auth` app. The lab's server
calls `auth` from outside, server to server, as the makers site does. Use it to test `auth.api.v1.codes` with no other
app. This folder has the server side. The page is `public/otp.html`.

| Where | Codes |
|---|---|
| `npm start` on your computer | Practice |
| `npm run otp` on your computer | Real |
| Hosted on Vercel | Practice. Real with the page's password, or for everyone, if you set it up. |
| Hosted on Cloudflare | Practice only. There is no setting that makes it send real codes. |

A request that reaches your computer through a tunnel such as ngrok is refused.

## Practice codes

This sends nothing and needs no Frappe site.

```bash
cd /Users/abhishek/Frappe/mock_server
npm start
```

Open `http://localhost:4321/otp.html`, or the hosted page. The page shows the code to type. Any number works, for example `+919876543210`. Two endings fail on purpose:

| Number ends in | You get |
|---|---|
| `429` | `CODE_LIMITED` |
| `503` | `CODE_PROVIDER_UNAVAILABLE` |

## Real codes from a local auth

**This sends real messages.**

1. On the local Frappe site, create an integration user with the role **Auth Code Client**. Generate its API key.
2. Copy `.env.example` to `.env` and fill it in. Git ignores `.env`.
3. Start the Frappe site.
4. Run `npm run otp`. Open `http://localhost:8012/otp.html`. With real codes, the page shows no practice note.

| Setting | Meaning |
|---|---|
| `AUTH_URL` | The local site, for example `http://flavorz.localhost:8002`. The lab refuses any other computer, so it cannot reach production. |
| `AUTH_API_KEY`, `AUTH_API_SECRET` | The integration user's key. The browser never gets it. |
| `ALLOWED_PHONES` | The only numbers that can get a code, separated by commas. If it is empty, no number can. |
| `PORT` | Optional. The default is 8012. |

Restart the lab after you change `.env`.

## Real codes on Vercel

**This sends real messages.** The page is public. So real codes need a password, or limits if you open the page to
everyone (see below). Without the password, codes are practice codes.

1. On the Frappe site, create an integration user with the role **Auth Code Client**. Generate its API key.
2. In Vercel, open the project. Go to **Settings > Environment Variables**. Add these for **Production** only:

| Setting | Meaning |
|---|---|
| `OTP_AUTH_URL` | The site that has the `auth` app. It must start with `https://`. |
| `OTP_AUTH_API_KEY`, `OTP_AUTH_API_SECRET` | The integration user's key. The browser never gets it. |
| `OTP_ALLOWED_PHONES` | The only numbers that can get a real code, separated by commas. |
| `OTP_PAGE_PASSWORD` | The page's password, at least 16 characters. Use a random one. |

3. Redeploy. Vercel gives new settings to new deployments only.
4. Open the hosted page. Type the password under **Password for real codes**. The practice note goes away.

If a setting is missing or wrong, real codes stay off and the practice note names the setting. If none is set, the page shows no
password field. To turn real codes off, remove `OTP_PAGE_PASSWORD` and redeploy.

### Open the page to everyone

Set `OTP_OPEN_TO_ALL` to `yes`, and the three `OTP_AUTH_` settings. Then every code is real, for any number, with no
password. `OTP_ALLOWED_PHONES` and `OTP_PAGE_PASSWORD` are not used. Any other value leaves the page closed.

The limits are counted in the project's Upstash Redis (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`). If Upstash
does not answer, no code is sent or checked.

| Setting | Limit | Default |
|---|---|---|
| `OTP_PHONE_PER_HOUR` | Codes for one number in an hour | 3 |
| `OTP_VISITOR_PER_HOUR` | Codes for one IP address in an hour | 10 |
| `OTP_TOTAL_PER_DAY` | Codes for the whole page in a day (UTC) | 100 |
| `OTP_PHONE_CHECKS_PER_HOUR` | Checks of a typed code for one number in an hour | 10 |
| `OTP_VISITOR_CHECKS_PER_HOUR` | Checks of a typed code for one IP address in an hour | 30 |

The error says when to try again.

## Test WhatsApp with a new number

WhatsApp may not deliver a message to a person who did not message the business in the last 24 hours. `auth` can still
answer success. To test this, use a phone that never messaged the business number, with its owner's permission. Look for
the message on the phone, not only for the success on the page.

## The page

- Choose the country and type the number. For a country that is not in the list, type the whole number with a plus.
- The page says which channel took the code. Auth Settings can send every code by one channel, whichever you ask for.
- The same number must wait 30 seconds for another code.
- **What came back** lists each reply: the HTTP status, how long it took and the error.

## Replies

The page lists each reply: the HTTP status, the time it took and the error code. The `auth` README explains the codes that come
from `auth`. These come from the lab:

| Error code | HTTP | When |
|---|---|---|
| `PHONE_INVALID` | 400 | The number has no plus and country code. |
| `PHONE_NOT_ALLOWED` | 403 | The number is not in `ALLOWED_PHONES`, or `OTP_ALLOWED_PHONES` on Vercel. |
| `PASSWORD_WRONG` | 401 | Vercel: the password is not right. |
| `CODE_LIMITED` | 429 | Vercel, open to everyone: a limit is reached. `auth` can also send it. |
| `LIMITS_UNAVAILABLE` | 503 | Vercel, open to everyone: Upstash does not answer. |
| `REAL_CODES_OFF` | 403 | Vercel: a password was typed, but a setting is missing or wrong. |
| `AUTH_UNREACHABLE` | 502 | `auth` is stopped, takes more than 13 seconds, or refuses the API key. |
| `BAD_REQUEST` | 400 | The request is not correct JSON. |
| `LAB_STOPPED` | None | The page gets no answer from the lab. |
| `FORBIDDEN` | 403 | The request does not come from the lab's own page on this computer. |

## Test

```bash
node --test otp_login_check/otp.test.js otp_login_check/hosted.test.js
```

The tests use the fake auth. They send nothing.
