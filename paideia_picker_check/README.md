# Paideia Application Media Picker Regression Kit

> **Local dev sites only.** Never run these scripts against staging or production sites: `seed.py` inserts and permanently deletes CRM records.

## What It Checks

- **`seed.py`**: Creates a throwaway CRM Lead (`PickerCheck`), a linked `Student Application Form`, two conversations (one for the lead with 2 inbound files, one unlinked with 1 inbound file), and writes `upload_new.pdf` beside the script. `teardown` permanently removes those records.
- **`flow_check.js`**: Runs 28 end-to-end Playwright checks against the Application Details media picker (panel rows, dialog ARIA, tabs, lead vs. My recent scope, search + empty state, attach existing file, Replace -> Upload New validation/cancel/upload, Tab focus trap, Esc + focus restore, 375px mobile width, Light theme toggle, and zero page/console errors).
- **`visual_check.js`**: Read-only screenshot suite (never attaches or uploads, so it can run repeatedly on the same seed). Captures 17 dialog-only PNGs: 8 states × Light & Dark themes (`01_lead_scope`, `02_mine_scope`, `03_card_selected`, `04_search_empty`, `05_upload_empty`, `06_status_ready`, `07_status_failed`, `08_dropzone_dragover`) plus `narrow_light_01_lead_scope.png` at 375px width, then restores Light theme.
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
