# OTP mock site

A small website that signs a person in with a one-time code from the `auth` app. It calls `auth` from outside, server
to server, as the makers site does. Use it to test `auth.api.v1.codes` with no other app.

It runs only on your computer, at `http://localhost:8012`. It is not part of the hosted app in this repo.

## Run it with the fake auth

This sends nothing and needs no Frappe site.

```bash
cd /Users/abhishek/Frappe/mock_server
npm run otp:fake
```

The page shows the code to type. Any number works, for example `+919876543210`. Two endings fail on purpose:

| Number ends in | You get |
|---|---|
| `429` | `CODE_LIMITED` |
| `503` | `CODE_PROVIDER_UNAVAILABLE` |

## Run it with a real local auth

**This sends real messages.**

1. On the local Frappe site, create an integration user with the role **Auth Code Client**. Generate its API key.
2. Copy `.env.example` to `.env` and fill it in. Git ignores `.env`.
3. Start the Frappe site.
4. Run `npm run otp`.

| Setting | Meaning |
|---|---|
| `AUTH_URL` | The local site, for example `http://flavorz.localhost:8002`. The tool refuses any other computer, so it cannot reach production. |
| `AUTH_API_KEY`, `AUTH_API_SECRET` | The integration user's key. The browser never gets it. |
| `ALLOWED_PHONES` | The only numbers that can get a code, separated by commas. If it is empty, no number can. |
| `PORT` | Optional. The default is 8012. |

Restart the tool after you change `.env`.

### Test WhatsApp with a new number

WhatsApp may not deliver a message to a person who did not message the business in the last 24 hours. `auth` can still
answer success. To test this, use a phone that never messaged the business number, with its owner's permission. Look for
the message on the phone, not only for the success on the page.

## Replies

The page lists each reply: the HTTP status, the time and the error code. The `auth` README explains the codes that come
from `auth`. These come from this tool:

| Error code | HTTP | When |
|---|---|---|
| `PHONE_INVALID` | 400 | The number has no plus and country code. |
| `PHONE_NOT_ALLOWED` | 403 | The number is not in `ALLOWED_PHONES`. |
| `AUTH_UNREACHABLE` | 502 | `auth` is stopped, takes more than 10 seconds, or refuses the API key. |
| `BAD_REQUEST` | 400 | The request is not correct JSON. |
| `FORBIDDEN` | 403 | The request does not come from this tool's page. |

## Test

```bash
node --test otp_login_check/otp.test.js
```

The tests use the fake auth. They send nothing.
