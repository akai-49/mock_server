# Meta Pixel & Dataset Test Lab

Standalone web app (runs locally on Node.js or on **Cloudflare Workers + Static Assets**) to test:
- **Direct Meta Pixel script integration (`<script>...</script>`)**: Paste your official Meta Pixel snippet directly into `<head>` or into the on-page script box. No manual Pixel ID or API Token form fields on the website.
- **Automatic detection**: Detects `fbq`, extracts the Pixel ID, initializes cookies (`_fbp`, `_fbc`), and enables Advanced Matching.
- **All 18 Meta Standard Events & Custom Events**: Click any event tile (`PageView`, `ViewContent`, `AddToCart`, `Purchase`, `Lead`, `Subscribe`, etc.) or fire all 18 events with one click.
- **Form Submission**: Real HTML form submission (`POST /api/form-submit`) triggering Meta `Lead` / `CompleteRegistration` / `Contact` events with semantic form inputs for the Event Setup Tool.
- **E-Commerce Funnel & Microdata**: Step through the shopping funnel with live Schema.org `Product` microdata tags on the page.
- **Live Event Log**: Inspect all event fires, event IDs, and custom data payloads in real time.

## Other tools in this repo

- [otp_login_check](otp_login_check/README.md): a local website that signs in with a one-time code from the `auth` app.
  It is not part of the hosted app.

## Run Locally (Node.js)

```bash
cd /Users/abhishek/Frappe/meta-capi-test-site
PORT=4321 npm start
```

Open `http://localhost:4321`.

## How to Add the Meta Pixel Script

1. **Option A (In the UI)**: Open `http://localhost:4321`, paste your `<!-- Meta Pixel Code --> <script>...</script>` into the "Meta Pixel Script" box, and click **Apply & Run Script**. (Saved in browser storage so it persists across refreshes).
2. **Option B (Direct in HTML)**: Paste your snippet inside `<head>` in `public/index.html` under the `<!-- META PIXEL BASE SCRIPT -->` comment. The site detects it automatically on load.

## Host on Vercel

Configured for **Vercel Edge Static CDN + Serverless API Functions** ([vercel.json](vercel.json) and [api/[...path].js](api/[...path].js)):

```bash
# Deploy to production on Vercel
npx vercel --prod
```

## Host on Cloudflare Workers + Static Assets

Uses [wrangler.jsonc](wrangler.jsonc) and [worker.js](worker.js) with Cloudflare Workers Static Assets (`./public/`):

```bash
cd /Users/abhishek/Frappe/meta-capi-test-site
npm run cf:dev       # Local Workers runtime preview
npm run cf:dry-run   # Validate bundle + config without deploying
npx wrangler login   # Authenticate with Cloudflare once
npm run cf:deploy    # Deploy to *.workers.dev (or custom domain)
```

## Features

- **Direct Meta Pixel script integration (`<script>...</script>`)**: Paste your official Meta Pixel snippet directly into `<head>` or into the on-page script box. No manual Pixel ID or API Token form fields on the website.
- **Automatic detection**: Detects `fbq`, extracts the Pixel ID, initializes cookies (`_fbp`, `_fbc`), and enables Advanced Matching.
- **All 18 Meta Standard Events & Custom Events**: Click any event tile (`PageView`, `ViewContent`, `AddToCart`, `Purchase`, `Lead`, `Subscribe`, etc.) or fire all 18 events with one click.
- **Dual-Signal Architecture & Deduplication Pipeline**: Visual interactive SVG diagram created with `diagram-design` principles illustrating the 3-zone lifecycle (Client Browser, Cloudflare/Vercel Edge Ingestion, Meta Cloud 48h Deduplication Engine).
- **Form Submission**: Real HTML form submission (`POST /api/form-submit`) triggering Meta `Lead` / `CompleteRegistration` / `Contact` events with semantic form inputs for the Event Setup Tool.
- **E-Commerce Funnel & Microdata**: Step through the shopping funnel with live Schema.org `Product` microdata tags on the page.
- **Live Event Log**: Inspect all event fires, event IDs, and custom data payloads in real time with copyable `event_id`s.

## Tests

```bash
cd /Users/abhishek/Frappe/meta-capi-test-site
npm test
```

## Webhook Lab

Three additional tabs — **Webhook Receiver**, **Inbound Sender**, and **Mentions** — turn this app into a shared hosted webhook test bench for MSuite outbound and inbound flows.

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

### Outbound Tests (Webhook Receiver tab)

1. Open the **Webhook Receiver** tab. A private bucket ID is generated and saved in `localStorage` (click **New bucket** anytime for a fresh one).
2. Copy your **Public Capture URL** (`https://<host>/hook/<bucket>`, any sub-path and HTTP method accepted).
3. Point your MSuite **Send Webhook** step at that URL.
4. Optionally configure **Reply Status**, **Delay**, `fail_next` (returns `503` N times), `drop_next` (drops socket in Node, returns `504` on Workers), **Reply Body**, and **Signing Secret** (`X-MSuite-Signature` = hex HMAC-SHA256 of `${X-MSuite-Timestamp}.${rawBody}`).
5. Inspect incoming requests in real time, verify HMAC signatures, and check the **Idempotency Keys** panel for `DUPLICATE` deliveries.

### Inbound Tests (Inbound Sender tab)

1. Open the **Inbound Sender** tab.
2. Enter your public MSuite **Inbound URL**, choose **MSuite Signature (HMAC-SHA256)** or **Bearer Token**, supply the secret, and edit the JSON payload.
3. Choose **Repeat Count (N)** and whether to reuse the **SAME** `X-MSuite-Idempotency-Key` or generate a **new** one each time, then click **Send Webhook** (proxied via `POST /api/webhook/send`, which blocks loopback/private/local hosts).
4. For local targets (such as `lemnia.localhost`), click **Copy curl** — the signature is computed locally in the browser with WebCrypto and the secret is never sent to this server.

### Mentions Tab (Who Tagged Us)

1. Open the **Mentions** tab. It shares the active bucket and polling state with **Webhook Receiver** (respecting **Pause** / **Resume**).
2. **What it shows**: Extracts MSuite Social Mention snapshots (direct or wrapped in `doc`, `data`, `record`, `payload`, or `message.doc`), deduplicates by `dedupe_key`, and groups mentions by user (`username`, falling back to `sender_id` or `(unknown)`) with summary cards (total mentions, unique users, top tagger, by type), filters (interaction type, platform, search), sort options, and expandable rows showing each mention's text, type, timestamp, and safe `http:`/`https:` link.
3. **Field map**: Expand **Field names (dotted path mapping)** to customize the dotted JSON paths for non-standard payload shapes; saved per bucket in `localStorage`.
4. **CSV export**: Click **Download CSV** to export the grouped mentions with RFC-4180 quoting and spreadsheet formula-injection neutralization (`'`).
5. **Test-request toggle**: Requests with `X-MSuite-Test: true` are excluded by default; check **Include test requests** to include them.
6. **Limits**: `GET /api/webhook/requests` returns at most `MAX_REQUESTS_PER_BUCKET` (default `200`) requests per bucket; older requests are dropped and the tab displays the active limit.

### Limits & Security

- **Limits**: 200 requests per bucket (`LTRIM`), 24-hour TTL (`EXPIRE 86400`), 256 KB max raw body. `Content-Length` is checked first and streaming readers (Node, Cloudflare Workers, Vercel) stop at `maxBodyBytes + 1` without buffering the rest, returning `413` and storing an oversized marker.
- **SSRF Guard (`POST /api/webhook/send`)**: Rejects non-HTTP(S) URLs, private/loopback/local hostnames, and sends with `redirect: "manual"` (3xx responses are returned as-is and never followed). On Node.js, hostnames are also resolved via `dns.lookup(host, { all: true })` and rejected if any returned IPv4/IPv6 (including IPv4-mapped IPv6) address is loopback, private, link-local, CGNAT, unspecified, or metadata. On Cloudflare Workers where `node:dns` is unavailable, only the hostname check applies.
- **Secret Handling**: Bucket signing secrets are kept in memory only on the client (never persisted in `localStorage`; any legacy `wh_lab_secret_*` keys are cleared on load). The UI displays a "secret is set" hint from the server's `hasSecret` flag and only sends `secret` when edited.
- **Security**: Bucket IDs are unguessable random strings (`^[A-Za-z0-9_-]{8,64}$`), but anyone with the bucket URL or ID can read or send to it. **Do not send real customer data or production secrets.**

## Audience Scenarios

The **Audience Scenarios** tab checks MSuite website audiences (the `LIVE TEST · …` audiences) against real Conversions API events.

- One made-up visitor per scenario (`aud-<runId>-<key>@example.com`, same `external_id`), with the events that should put that visitor in or keep them out of one audience. The scenario list and expected results are in `public/audience-scenarios.js`. The events are built in `scenarios.js`.
- **Preview (dry run)** builds the batch, shows the payload and sends nothing. **Send to Meta** posts one batch to the dataset after a confirmation.
- Route: `POST /api/capi/audience-scenarios` with `{ datasetId, accessToken?, siteUrl, runId?, dryRun? }`. `dryRun` must be `true` or `false`. A blank user agent gets a fixed one, because Meta needs it on website events. Network failures return 502. The response never contains the token.
- Without a token in the body, the server uses `META_CAPI_ACCESS_TOKEN` only for dataset IDs listed in `META_CAPI_ALLOWED_DATASET_IDS` (comma-separated). This stops a hosted copy from spending the token on any dataset.
- The events are real (no `test_event_code`), because Meta does not use test events for audiences. They appear in the dataset's event history.
- Each run uses a new run ID, so new visitors never mix with older runs.

Limits:
- Meta adds only people it can match to a Facebook or Instagram account. Made-up `example.com` visitors can stay unmatched, and Meta shows small audiences as "Below 1000". The tab proves that the events arrive with the right fields (check **Events Manager → Overview**). To see real membership, send events for real, consenting people.
- Events must be less than 7 days old. Audiences can take a few hours to update.

```bash
META_CAPI_ACCESS_TOKEN=... META_CAPI_ALLOWED_DATASET_IDS=<dataset id> PORT=4321 npm start   # or paste the token in the tab
node --test tests/audience-scenarios.test.js
```
