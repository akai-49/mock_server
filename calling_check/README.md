# Calls

The **Calls** page of the test lab uses the AI Calling API of MSuite as an outside application does. The browser talks to
the lab's server, and only that server calls the site, with the API key. The API is in `docs/AI Calling API.md` of the
workspace. This folder has the server side. The page is `public/calls.html`.

| | Practice | Real calls |
|---|---|---|
| Phones ring | No | Yes. **It costs money.** |
| Site | On this computer | A deployed site, `https://` |
| Voice backend | `voice-backend-stub.js` | The deployed one |

The page works on your own computer, and on Vercel behind a password. The Cloudflare copy has no calling routes.

## Practice

1. Start the client bench: `bench start`.
2. Prepare the site. Run this in the `sites` folder of the bench:

   ```bash
   ../env/bin/python <mock_server>/calling_check/setup_site.py \
     --site-url http://<site>.localhost:<port> --user <email of the application's user> \
     --number <number in AI Calling Number Setup> --assistant <ID of an active Outbound assistant> \
     --phones "+12025550101,+12025550102,+12025550103,+12025550104" --stub-port 8007
   ```

   It makes the user, shares the number with it, opens the calling hours, sets **Provider URL** in MSuite Settings to the
   stand-in, and writes `calling_check/.env`. Until you undo it, other features of the site that use the provider do not
   work. The numbers above are reserved for fiction: they belong to nobody.
3. In `mock_server`, run `npm run calls:backend` in one terminal and `npm run calls` in another.
4. Open `http://localhost:4321/calls.html`.

The last digit of the called number picks the end of the call:

| Digit | End |
|---|---|
| `1` | `No Answer` |
| `2` | `Busy` |
| other | They talk, and each question gets the answer "practice answer" |

In a browser call you hear yourself. The stand-in makes no recording and does not try an unanswered call again.

**Put the site back**, in the same `sites` folder: `../env/bin/python <mock_server>/calling_check/setup_site.py --undo`

## Real calls

**These calls ring real phones and cost money.**

1. On the deployed site, follow section 10 of `AI Calling API.md`: a user, a shared number and an assistant.
2. Put its address, key, number and assistant in `calling_check/.env`. **Replace `ALLOWED_PHONES`** with your own phones.
3. Run `npm run calls` only, without the stand-in.

## On Vercel

**These calls are real too.** The page is public, so it shows and does nothing until a person types its password.
`hosted.js` answers there.

1. In Vercel, open **Settings > Environment Variables**. Add these for **Production** only: `CALL_SITE_URL`,
   `CALL_API_KEY`, `CALL_API_SECRET`, `CALL_FROM_NUMBER`, `CALL_ASSISTANT`, `ALLOWED_PHONES` and `CALL_PAGE_PASSWORD`.
2. Redeploy. Vercel gives new settings to new deployments only.
3. Open `/calls.html` and type the password. If a setting is missing or wrong, the page names it.

`CALL_SITE_URL` must start with `https://`. For a site on your computer, use a tunnel with a fixed address, and let only
this application through. **Check the API key in the tunnel, not only the path:** Frappe runs a `cmd` parameter on every
path, so with a path rule alone anyone could log in. The rule for ngrok, in the tunnel's `traffic_policy`:

```yaml
on_http_request:
  - expressions:
      - "!req.url.path.startsWith('/api/method/ai_calling.ai_calling.api_v1.') || !hasReqHeader('Authorization') || getReqHeader('Authorization')[0] != 'token <key>:<secret>'"
    actions:
      - type: deny
        config:
          status_code: 404
```

To turn calls off, remove `CALL_PAGE_PASSWORD` and redeploy, or stop the tunnel. Webhook messages of a hosted copy go to
the **Receive** page.

## Settings

| Setting | Meaning |
|---|---|
| `CALL_SITE_URL` | The MSuite site. Plain `http://` only for a site on this computer |
| `CALL_API_KEY`, `CALL_API_SECRET` | Key of the application's user. The browser never gets it |
| `CALL_FROM_NUMBER` | The number that is shared with this user |
| `CALL_ASSISTANT` | ID of the assistant. Empty: staff calls only |
| `ALLOWED_PHONES` | The only numbers that can be called, separated by commas. Empty: none |
| `CALL_PAGE_PASSWORD` | Vercel only: the page's password, at least 16 characters. Use a random one |
| `CALL_STAFF_ID` | The staff member's ID in a staff call. Default `test-lab` |
| `CALL_SITE_TIMEOUT_SECONDS` | How long the lab waits for the site, 1 to 55. Default 40 |
| `CALL_READ_EVERY_SECONDS` | How often the page reads the call, 1 to 60. Default 3 |
| `CALL_WEBHOOK_SECRET` | Signing secret of the webhook. Empty: the lab takes no webhook. Not used on Vercel |
| `VOICE_STUB_PORT`, `PROVIDER_KEY`, `PROVIDER_SECRET` | For the stand-in only |

Restart the lab after you change `.env`. Git ignores it.

## Webhook

MSuite sends webhooks to a public `https://` address only, so a lab on your computer needs a tunnel. The path is
`/api/calls/webhook`. The lab checks the signature and the time, and shows the message on the page. Every other calling
route refuses a request that comes through a tunnel. Without a webhook, the page reads the call every few seconds.
