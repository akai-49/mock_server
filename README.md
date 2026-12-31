# MSuite Test Lab

One website to test the Meta Pixel, Meta audiences, webhooks, AI calling and sign-in codes. It runs on your computer with Node.js, or hosted on Vercel or Cloudflare Workers. It has no build step.

## Pages

The sidebar on the left opens every tool. Each page has its own address, so you can bookmark it. Your work is in the
middle, and what came back is on the dark side at the right.

The **Light** and **Dark** buttons are under the menu. Until you press one, the lab follows your computer's setting. The
browser keeps your choice.

| Group | Page | Address | Use it to |
|---|---|---|---|
| Meta | Pixel setup | `/#setup` | Paste your Meta Pixel code once, and see the pixel ID and the `_fbp` and `_fbc` cookies |
| Meta | Events | `/#events` | Send any of the 18 standard events, all of them, or your own |
| Meta | Lead form | `/#form` | Submit a real form (`POST /api/form-submit`) with its event and Advanced Matching data |
| Meta | Shop funnel | `/#funnel` | Walk one product from search to purchase, with live Schema.org `Product` data |
| Meta | How it works | `/#how` | See how a browser event and a server event reach Meta and count once |
| Meta | Audience scenarios | `/#audiences` | Check website audiences with made-up visitors |
| Webhooks | Receive | `/#receive` | Capture requests at your own URL, check signatures and find duplicates |
| Webhooks | Send | `/#send` | Send signed requests to an MSuite inbound URL |
| Webhooks | Mentions | `/#mentions` | See who tagged you, from the captured requests |
| Calling | Calls | `/calls.html` | Call a person through the AI Calling API, as an outside application does. Practice calls ring no phone. Works on your own computer, and on Vercel with settings that you type on the page. See [calling_check](calling_check/README.md) |
| Calling | Website widget | `/widget.html` | Test the AI Calling website widget. Paste the code from MSuite (assistant, **Embed & widgets**) on the page; the browser saves it for the next visit. Use **Load the script from another address** when the code uses a free ngrok address, because browsers get a warning page instead of the script. In MSuite, turn the widget on and add the page address shown on the page to its allowed websites |
| Sign-in | OTP codes | `/otp.html` | Sign in with a one-time code from the `auth` app. Practice codes need nothing. Real codes work on your own computer, and on Vercel with a password or for everyone within limits. See [otp_login_check](otp_login_check/README.md) |

On the Meta and Webhooks pages, the strip at the top says if the page sends something out. Amber: it does. Pale: it does
not. OTP codes, Calls and Website widget have no strip: a note says when codes are practice codes, and when calls or widget sessions are real.

The typeface is Schibsted Grotesk, in `public/fonts` with its licence (SIL Open Font License). Nothing loads from
another host, except a Meta Pixel or Website widget that you add.

OTP codes, Calls and Website widget are separate documents, so that a pasted Meta Pixel never runs where a phone number, a code or the calling widget is used.

## Run locally

```bash
cd /Users/abhishek/Frappe/mock_server
npm start          # http://localhost:4321, or set PORT. OTP codes are practice codes: nothing is sent.
npm run calls      # http://localhost:4321, on this computer only, with the Calls page set up.
npm run otp        # http://localhost:8012, on this computer only. OTP codes are real messages.
```

## Add the Meta Pixel code

- **On the page**: open **Pixel setup**, paste your code and press **Apply and run**. The browser saves it for the next visit.
- **In the file**: paste it inside `<head>` in `public/index.html`, under the `META PIXEL BASE SCRIPT` comment.

## Host on Vercel

Configured for **Vercel Edge Static CDN + Serverless API Functions** ([vercel.json](vercel.json) and [api/[...path].js](api/[...path].js)):

```bash
# Deploy to production on Vercel
npx vercel --prod
```

## Host on Cloudflare Workers + Static Assets

Uses [wrangler.jsonc](wrangler.jsonc) and [worker.js](worker.js) with Cloudflare Workers Static Assets (`./public/`):

```bash
cd /Users/abhishek/Frappe/mock_server
npm run cf:dev       # Local Workers runtime preview
npm run cf:dry-run   # Validate bundle + config without deploying
npx wrangler login   # Authenticate with Cloudflare once
npm run cf:deploy    # Deploy to *.workers.dev (or custom domain)
```

## Tests

```bash
cd /Users/abhishek/Frappe/mock_server
npm test
```

## Webhook Lab

The **Receive**, **Send** and **Mentions** pages turn this app into a shared hosted webhook test bench for MSuite outbound and inbound flows.

### Vercel + Upstash Redis Setup

Vercel serverless instances do not share process memory across invocations, so hosted deployments require Upstash Redis:

1. In your Vercel project, open **Integrations / Marketplace** and add **Upstash Redis**.
2. Ensure these environment variables are linked to your Vercel project:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`
3. Optional environment variables (with defaults):
   - `MAX_REQUESTS_PER_BUCKET` (default `200`)
   - `BUCKET_TTL_SECONDS` (default `86400` = 24 hours)
   - `WEBHOOK_MAX_BODY_BYTES` (default `262144` = 256 KB)
   - `MAX_DELAY_SECONDS` (default `10`)
   - `SENDER_ALLOWED_HOSTS` (optional comma-separated hostname allow-list for `POST /api/webhook/send`)

When `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are not set (such as local `npm start` and `npm test`), `store.js` automatically falls back to an in-memory `Map`.

### Outbound tests (Receive page)

1. Open **Receive**. A private bucket ID is generated and saved in `localStorage` (click **New bucket** anytime for a fresh one).
2. Copy your **Capture URL** (`https://<host>/hook/<bucket>`, any sub-path and HTTP method accepted).
3. Point your MSuite **Send Webhook** step at that URL.
4. Optionally open **How this URL answers** and set **Reply status**, **Delay in seconds**, **Fail the next** (returns `503` N times), **Drop the next** (drops the socket in Node, returns `504` on Workers), **Reply body**, and **Signing secret** (`X-MSuite-Signature` = hex HMAC-SHA256 of `${X-MSuite-Timestamp}.${rawBody}`).
5. Inspect incoming requests in real time, verify HMAC signatures, and check **Idempotency keys** for duplicate deliveries.

### Inbound tests (Send page)

1. Open **Send**.
2. Enter your public MSuite **Inbound URL**, choose **MSuite signature** (HMAC-SHA256) or **Bearer token**, supply the secret, and edit the JSON payload.
3. Choose **Times to send** and whether each repeat uses the same `X-MSuite-Idempotency-Key` or a new one, then press **Send webhook** (proxied via `POST /api/webhook/send`, which blocks loopback/private/local hosts).
4. For local targets (such as `lemnia.localhost`), press **Copy as curl**: the signature is computed locally in the browser with WebCrypto and the secret is never sent to this server.

### Mentions page

1. Open **Mentions**. It shares the active bucket and polling state with **Receive** (respecting **Pause** / **Resume**).
2. **What it shows**: Extracts MSuite Social Mention snapshots (direct or wrapped in `doc`, `data`, `record`, `payload`, or `message.doc`), deduplicates by `dedupe_key`, and groups mentions by user (`username`, falling back to `sender_id` or `(unknown)`) with totals (mentions, people, most active, types), filters (interaction type, platform, search), sort options, and expandable rows showing each mention's text, type, timestamp, and safe `http:`/`https:` link.
3. **Field map**: Open **Field names** to customize the dotted JSON paths for non-standard payload shapes; saved per bucket in `localStorage`.
4. **CSV export**: Click **Download CSV** to export the grouped mentions with RFC-4180 quoting and spreadsheet formula-injection neutralization (`'`).
5. **Test-request toggle**: Requests with `X-MSuite-Test: true` are excluded by default; check **Include test requests** to include them.
6. **Limits**: `GET /api/webhook/requests` returns at most `MAX_REQUESTS_PER_BUCKET` (default `200`) requests per bucket; older requests are dropped and the page shows the limit.

### Limits & Security

- **Limits**: 200 requests per bucket (`LTRIM`), 24-hour TTL (`EXPIRE 86400`), 256 KB max raw body. `Content-Length` is checked first and streaming readers (Node, Cloudflare Workers, Vercel) stop at `maxBodyBytes + 1` without buffering the rest, returning `413` and storing an oversized marker.
- **SSRF Guard (`POST /api/webhook/send`)**: Rejects non-HTTP(S) URLs, private/loopback/local hostnames, and sends with `redirect: "manual"` (3xx responses are returned as-is and never followed). On Node.js, hostnames are also resolved via `dns.lookup(host, { all: true })` and rejected if any returned IPv4/IPv6 (including IPv4-mapped IPv6) address is loopback, private, link-local, CGNAT, unspecified, or metadata. On Cloudflare Workers where `node:dns` is unavailable, only the hostname check applies.
- **Secret Handling**: Bucket signing secrets are kept in memory only on the client (never persisted in `localStorage`; any legacy `wh_lab_secret_*` keys are cleared on load). The UI displays a "secret is set" hint from the server's `hasSecret` flag and only sends `secret` when edited.
- **Security**: Bucket IDs are unguessable random strings (`^[A-Za-z0-9_-]{8,64}$`), but anyone with the bucket URL or ID can read or send to it. **Do not send real customer data or production secrets.**

## Audience Scenarios

The **Audience scenarios** page checks MSuite website audiences (the `LIVE TEST · …` audiences) against real Conversions API events.

- One made-up visitor per scenario (`aud-<runId>-<key>@example.com`, same `external_id`), with the events that should put that visitor in or keep them out of one audience. The scenario list and expected results are in `public/audience-scenarios.js`. The events are built in `scenarios.js`.
- **Preview** builds the batch, shows the payload and sends nothing. **Send to Meta** posts one batch to the dataset after a confirmation.
- Route: `POST /api/capi/audience-scenarios` with `{ datasetId, accessToken?, siteUrl, runId?, dryRun? }`. `dryRun` must be `true` or `false`. A blank user agent gets a fixed one, because Meta needs it on website events. Network failures return 502. The response never contains the token.
- Without a token in the body, the server uses `META_CAPI_ACCESS_TOKEN` only for dataset IDs listed in `META_CAPI_ALLOWED_DATASET_IDS` (comma-separated). This stops a hosted copy from spending the token on any dataset.
- The events are real (no `test_event_code`), because Meta does not use test events for audiences. They appear in the dataset's event history.
- Each run uses a new run ID, so new visitors never mix with older runs.

Limits:
- Meta adds only people it can match to a Facebook or Instagram account. Made-up `example.com` visitors can stay unmatched, and Meta shows small audiences as "Below 1000". The page proves that the events arrive with the right fields (check **Events Manager → Overview**). To see real membership, send events for real, consenting people.
- Events must be less than 7 days old. Audiences can take a few hours to update.

```bash
META_CAPI_ACCESS_TOKEN=... META_CAPI_ALLOWED_DATASET_IDS=<dataset id> PORT=4321 npm start   # or paste the token on the page
node --test tests/audience-scenarios.test.js
```
