# Paideia Application Media Picker Regression Kit

> **Local dev sites only.** Never run these scripts against staging or production sites: `seed.py` inserts and permanently deletes CRM records.

## What It Checks

- **`seed.py`**: Creates a throwaway CRM Lead (`PickerCheck`), a linked `Student Application Form`, two conversations (one for the lead with 2 inbound files, one unlinked with 1 inbound file), and writes `upload_new.pdf` beside the script. `teardown` permanently removes those records.
- **`flow_check.js`**: Runs 28 end-to-end Playwright checks against the Application Details media picker (panel rows, dialog ARIA, tabs, lead vs. My recent scope, search + empty state, attach existing file, Replace -> Upload New validation/cancel/upload, Tab focus trap, Esc + focus restore, 375px mobile width, Light theme toggle, and zero page/console errors).
- **`visual_check.js`**: Read-only screenshot suite (never attaches or uploads, so it can run repeatedly on the same seed). Captures 17 dialog-only PNGs: 8 states × Light & Dark themes (`01_lead_scope`, `02_mine_scope`, `03_card_selected`, `04_search_empty`, `05_upload_empty`, `06_status_ready`, `07_status_failed`, `08_dropzone_dragover`) plus `narrow_light_01_lead_scope.png` at 375px width, then restores Light theme.
- **`agent_seed.py`** and **`agent_portal_check.js`**: the Agent portal "Documents" drawer for sales agents (partners), run as real portal sign-ins. See "Agent portal documents" below.
- **`compare.py`**: Compares two screenshot directories pixel-by-pixel in RGBA mode via Pillow (`ImageChops.difference`) and exits `0` only if the file sets match and every pair is identical.

## Requirements

- A Frappe bench with `paideia_crm` installed and a running local dev server
- Python with **Pillow** (`PIL`) installed (for `compare.py`; the bench Python env has both `frappe` and `PIL`)
- Node.js with **Playwright** installed (any install location, passed via `PLAYWRIGHT_MODULE` if not resolvable as `"playwright"`)

## Environment Variables

| Variable | Used By | Required | Description / Default |
|---|---|---|---|
| `BENCH_DIR` | `seed.py` | Yes | Path to `frappe-bench` |
| `SITE` | `seed.py` | Yes | Frappe site name inside `BENCH_DIR/sites` |
| `STATE_FILE` | `seed.py` | No | Path to seed state JSON (default: `./seed_state.json` beside `seed.py`) |
| `BASE_URL` | `flow_check.js`, `visual_check.js` | Yes | Local site base URL (e.g. `http://lemnia.localhost:8001`) |
| `FRAPPE_USER` | `flow_check.js`, `visual_check.js` (optional in `seed.py`) | Yes | Frappe login username (e.g. `Administrator`) |
| `FRAPPE_PASSWORD` | `flow_check.js`, `visual_check.js` | Yes | Frappe login password (use the local dev password from the project notes) |
| `PLAYWRIGHT_MODULE` | `flow_check.js`, `visual_check.js` | No | Package name or path passed to `require(...)` (default: `playwright`) |
| `OUT_DIR` | `flow_check.js` | No | Directory for flow check screenshots (default: `./out`) |

## Worked Example (Lemnia Local Dev)

```bash
cd /Users/abhishek/Frappe/mock_server/paideia_picker_check

export BENCH_DIR=/Users/abhishek/Frappe/lemnia_client/frappe-bench
export SITE=lemnia.localhost
export BASE_URL=http://lemnia.localhost:8001
export FRAPPE_USER=Administrator
export FRAPPE_PASSWORD="<local dev password from project notes>"
export PLAYWRIGHT_MODULE=/path/to/node_modules/playwright

# 1. Seed throwaway data (creates seed_state.json and upload_new.pdf)
"$BENCH_DIR/env/bin/python" seed.py seed
LEAD=$(python3 -c 'import json; print(json.load(open("seed_state.json"))["lead"])')

# 2. Run the 28-step functional flow check
node flow_check.js "$LEAD"

# 3. Run the read-only visual check twice and verify pixel-identical output
node visual_check.js "$LEAD" /tmp/vc_before
node visual_check.js "$LEAD" /tmp/vc_before2
"$BENCH_DIR/env/bin/python" compare.py /tmp/vc_before /tmp/vc_before2

# 4. Tear down throwaway records from the site
"$BENCH_DIR/env/bin/python" seed.py teardown
```

## Check as real users (`roles_check.js`)

`flow_check.js` logs in as one user. `roles_check.js` goes through ten test users, one per role mix, and checks for each: the Edit and Upload buttons, the list API, attaching a chat file, and that another customer's file is refused. It found a real bug that Administrator-only checks hid.

The users must exist first. Real accounts get a profile role (`MSuite Sales`, `Support`, `Marketing`, `Admin`) plus the Frappe roles of the modules switched on for that profile (for example `Sales User` for CRM and `Inbox Agent` for the inbox). msuite refuses a user with none of its product roles ("no access"), and CRM shows a non-admin only leads they own, so the check makes each user the lead's owner (`seed.py own <user>`).

| User | Roles | Expected |
|------|-------|----------|
| `picker.admin` | MSuite Admin, Sales Manager | Edit, Upload, sees chat files |
| `picker.paideiaadmin` | Paideia CRM Admin, Sales User, Inbox Agent | Edit, Upload, sees chat files |
| `picker.sales`, `picker.support` | profile role + Sales User + Inbox Agent + channel roles | Edit, Upload, sees chat files |
| `picker.inboxagent` | Sales User, Inbox Agent, MSuite Sales | Edit, Upload, sees chat files |
| `picker.marketing` | MSuite Marketing, Sales User, channel roles (no inbox) | Edit, Upload, chat list empty |
| `picker.manager` | Sales Manager, Email User (no inbox) | Edit, Upload, chat list empty |
| `picker.sysmanager` | System Manager | no Edit, no Upload, API refused (not an editor role) |
| `picker.agent`, `picker.agentcrm` | Sales Agent (+ Sales User) | sent to the Agent portal, no Application Details tab |

The chat list follows the inbox rules, not the editor roles: a user without an inbox role (`Inbox Agent`, `MSuite Admin`, ...) gets `blocked_reason: "no_inbox_access"` from `list_application_media`. The picker then shows "Your account cannot open chats…" with a **Use Upload New** button (search and toggle hidden), and they can only use **Upload New**. `roles_check.js` checks the API field, the message, the button and that the button opens the upload tab; users with inbox access must see chat cards and no message. A `roles_<user>_blocked.png` screenshot is saved for each blocked user.

```bash
export PICKER_USER_PASSWORD="<the password you set for the picker.* users>"
node roles_check.js "$LEAD"      # after seed.py seed, same env as above plus BENCH_DIR and SITE
```
Create the users with your own script or the Frappe desk; set `PICKER_USER_DOMAIN` if they do not use `@example.com`.

## Agent portal documents

A sales agent (a `custom_crm` partner sign-in with the `Sales Agent` role) works only in the Agent portal at `/msuite/sales/portal`. A click on a student opens a **Documents** drawer where they upload checklist documents. `agent_seed.py` makes a team, two portal agents with the password from `PICKER_USER_PASSWORD`, and three students: one with an application form and one without (agent A), and one that belongs to agent B. It also writes `agent_upload.pdf`.

```bash
# same env as above, plus PICKER_USER_PASSWORD; clear the site cache once so the portal feature hook loads
bench --site "$SITE" clear-cache
"$BENCH_DIR/env/bin/python" agent_seed.py seed
node agent_portal_check.js          # 36 checks; screenshots in ./out (agent_drawer_*.png)
"$BENCH_DIR/env/bin/python" agent_seed.py teardown
```

The check signs in as agent A and B and as a staff user, and covers: A sees only their own students; the drawer lists the 5 checklist documents; an upload becomes a private file owned by A on the application form, with a Comment on the Lead; replacing a document; the same bytes in a second slot; A cannot list or upload for B's student and gets the identical "Record not found." as for a missing record; B uploading bytes that A already stored works (no permission error) and cannot see A's student; a wrong file type is refused; Esc closes the drawer and focus returns to the row; a student without an application form shows the empty state and is refused by the API; no sideways scrolling at 375px; a staff sign-in and a Guest are refused by the agent API; focus moves into the drawer on open and Tab never leaves it; the file input gets `accept` from the server's `upload_limits`, and a wrong file type or a file one byte over the limit is stopped in the drawer before any request. `agent_seed.py show` prints what staff would see for A's student.

## Shared drawer keyboard check

`drawer_focus_check.js` is read-only. It signs in with `FRAPPE_USER` / `FRAPPE_PASSWORD`, opens the shared `Drawer.vue` from a row on two other screens (CRM contacts and E-commerce items), and checks that focus lands inside the drawer, 25 Tab presses and a Shift+Tab never leave it, and Esc closes it. Screenshots go to `./out`.

```bash
BASE_URL=http://lemnia.localhost:8001 FRAPPE_USER=Administrator FRAPPE_PASSWORD=<local password> node drawer_focus_check.js
```
