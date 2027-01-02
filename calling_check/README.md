# Calls

The **Calls** page of the test lab uses the AI Calling API of MSuite as an outside application does. The browser talks to
the lab's server, and only that server calls the site, with the API key. The API is in `docs/AI Calling API.md` of the
workspace. This folder has the server side. The page is `public/calls.html`.

| | Practice | Real calls |
|---|---|---|
| Phones ring | No | Yes. **It costs money.** |
| Site | On this computer | A deployed site, `https://` |
| Voice backend | `voice-backend-stub.js` | The deployed one |

The page works on your own computer, and on Vercel with settings that you type on the page. The Cloudflare copy has no calling routes.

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

In a browser call you hear yourself. Incoming calls do not work in practice, because the stand-in gives no login. The stand-in makes no recording and does not try an unanswered call again.

**Put the site back**, in the same `sites` folder: `../env/bin/python <mock_server>/calling_check/setup_site.py --undo`

## Real calls

**These calls ring real phones and cost money.**

1. On the deployed site, follow `AI Calling API - Staff Setup.md`: a user, a shared number and an assistant.
2. Put its address, key, number and assistant in `calling_check/.env`. Type the numbers to call on the page. To limit the calls to your own phones, put them in `ALLOWED_PHONES`.
3. Run `npm run calls` only, without the stand-in.

## Incoming calls

This needs a real site and number: **Answered By** Team and your user as **External Application User** (`AI Calling API - Staff Setup.md`).

1. Select **Open the phone**. In the phone window, select **Receive calls** and allow the microphone. The page gets a login with `get_phone_login`. The API key stays on the server.
2. Type a **Personal phone** and select **Save**. It rings when nobody answers in a browser. An empty phone removes it.
3. Call the number from another phone. Select **Answer** or **Decline** in the phone window.

The staff member is `CALL_STAFF_ID`. Some seconds after the call, the list shows its status and who answered.

## On Vercel

**These calls are real too.** `hosted.js` answers there. Vercel needs no setting for calls: you type them on the page.

1. Open `/calls.html` and fill in the form. The names are the ones of the table below, in plain words.
2. Select **Save the settings**. If one is missing or wrong, the page names it.

The settings go to the lab's server once and come back as a cookie that no script can read, for 7 days. The server keeps
nothing, so each browser has its own settings. The page never shows the key and the secret again. Leave both empty in an
edit to keep them. A new site address needs them again. Without someone's own API key, the public page calls nobody.

The site address must start with `https://` and be public. For a site on your computer, use a tunnel with a fixed address, and let only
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

If the tunnel's address already serves another program, keep it: send only this path to an internal address with ngrok's
`forward-internal` action, after the rule above.

To turn calls off, select **Forget the settings**, or stop the tunnel. To lock out every browser, make a new API key.
Webhook messages of a hosted copy go to
the **Receive** page.

## The phone

The phone floats at the bottom right of the Calls page. Browser calls and incoming calls run in it. You can drag it by its
head and make it small.

- To receive calls, open the phone and select **Receive calls**.
- **An incoming call shows in every open Calls tab of the browser.** Answer it in the tab that you use: the talk is there.
- **You can refresh the page during a call, outgoing or incoming.** The phone joins the call again after a moment. If the browser gives no
  sound at once, select **Continue the call**.
- An incoming call rings again in the same browser, and the phone answers it by itself. If you had not answered yet,
  the phone shows **Answer** and **Decline** again.
- The voice backend and the site need a version that keeps a call during a refresh. With an older one, a refresh ends the call.

## Notes

The box **Notes** shows when the page knows a call, outgoing or incoming. Choose the call, type the note and select
**Save the note**. A note can have a title, tags, a reminder time and files up to 3 MB, because Vercel refuses bigger requests.

- What you type stays in this browser tab until it is saved, also after a refresh. A chosen file does not.
- **Reminders** at the top shows each note whose time has come. The page looks once a minute. **Done** removes the reminder and keeps the note.
- The notes belong to the staff member `CALL_STAFF_ID`. They are saved in MSuite, so its people see them in the CRM and in the call list.
- The site needs a version of `ai_calling` that has notes. With an older one, the box says that the site gave no answer of the API.

## The sound of a browser call

The folder `public/ai-calling-browser` has copies of five files of the npm package `ai-calling-browser` 0.3.0: `index.js`,
`incoming.js`, `line.js`, `widget.js` and `mic-worklet.js`. Its source is `sdk/browser` in the app `ai_calling`. Do not edit the copies.
After a change of the package, copy the five files again and write the version here. `public/plivobrowsersdk.js` is the file `dist/plivobrowsersdk.js`
of the npm package `plivo-browser-sdk` 2.2.22, with its license beside it.

## Settings

In `calling_check/.env` on your own computer, and in the form on Vercel.

| Setting | Meaning |
|---|---|
| `CALL_SITE_URL` | The MSuite site. Plain `http://` only for a site on this computer |
| `CALL_API_KEY`, `CALL_API_SECRET` | Key of the application's user. The browser never gets it |
| `CALL_FROM_NUMBER` | The number that is shared with this user |
| `CALL_ASSISTANT` | ID of the assistant. Empty: staff calls only |
| `ALLOWED_PHONES` | The only numbers that can be called, separated by commas. Empty: any number |
| `CALL_STAFF_ID` | The staff member's ID, in a staff call and for incoming calls. Default `test-lab` |
| `CALL_SITE_TIMEOUT_SECONDS` | How long the lab waits for the site, 1 to 55. Default 40 |
| `CALL_READ_EVERY_SECONDS` | How often the page reads the call, 1 to 60. Default 3 |
| `CALL_WEBHOOK_SECRET` | Signing secret of the webhook. Empty: the lab takes no webhook. Not used on Vercel |
| `VOICE_STUB_PORT`, `PROVIDER_KEY`, `PROVIDER_SECRET` | For the stand-in only |

Restart the lab after you change `.env`. Git ignores it.

## Webhook

MSuite sends webhooks to a public `https://` address only, so a lab on your computer needs a tunnel. The path is
`/api/calls/webhook`. The lab checks the signature and the time, and shows the message on the page. Every other calling
route refuses a request that comes through a tunnel. Without a webhook, the page reads the call every few seconds.
