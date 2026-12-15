"""Seed and tear down throwaway CRM data for the Paideia media picker browser checks.

Usage:
    $BENCH_DIR/env/bin/python seed.py seed|teardown

Required environment variables:
    BENCH_DIR   Path to the frappe-bench directory.
    SITE        Frappe site name inside BENCH_DIR/sites.

Optional environment variables:
    STATE_FILE  Path to the state JSON file (default: ./seed_state.json beside this script).
    FRAPPE_USER Frappe user for seeding and chat assignment (default: Administrator).
"""

import json
import os
import random
import sys
import time

import frappe

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
SITES_DIRNAME = "sites"
DEFAULT_STATE_FILENAME = "seed_state.json"
UPLOAD_PDF_FILENAME = "upload_new.pdf"
UNIQUE_PDF_TAIL = "\n%seed-{token}\n"  # a comment after %%EOF: still a valid PDF, different bytes
UNIQUE_TOKEN_LENGTH = 12
UNIQUE_PNG_SIZE = (4, 4)
UNIQUE_COLOUR_RANGE = 256
DEFAULT_FRAPPE_USER = "Administrator"

LEAD_FIRST_NAME = "PickerCheck"
LEAD_HASH_LENGTH = 6
LEAD_EMAIL_TEMPLATE = "picker-check-{hash}@example.invalid"

APP_DOCTYPE = "Student Application Form"
APP_UNIVERSITY = "University of the West of Scotland"
APP_CURRENT_STEP = 8
APP_FORM_STATUS = "Submitted"
APP_LINK_FIELD = "paideia_application_ref"

LEAD_CHAT_TITLE = "PickerCheck chat"
OTHER_CHAT_TITLE = "Someone Else chat"
LEAD_PDF_NAME = "passport-scan.pdf"
LEAD_PNG_NAME = "offer letter.png"
OTHER_PDF_NAME = "other-customer-cv.pdf"

VALID_COMMANDS = ("seed", "teardown", "own")  # own <user>: make <user> the seeded lead's owner
MAX_DEADLOCK_RETRIES = 10
DEADLOCK_RETRY_DELAY_SECS = 1.0


# Read and validate required environment configuration for bench site access.
# Params: none (reads BENCH_DIR, SITE, STATE_FILE, FRAPPE_USER from os.environ).
# Returns: tuple (bench_dir, site, state_file, frappe_user).
# Side effects: exits with status 1 and prints an error to stderr if config is invalid.
def load_config():
    bench_dir = os.environ.get("BENCH_DIR", "").strip()
    site = os.environ.get("SITE", "").strip()
    state_file = os.environ.get("STATE_FILE", "").strip() or os.path.join(
        SCRIPT_DIR, DEFAULT_STATE_FILENAME
    )
    frappe_user = os.environ.get("FRAPPE_USER", "").strip() or DEFAULT_FRAPPE_USER

    missing = []
    if not bench_dir:
        missing.append("BENCH_DIR")
    if not site:
        missing.append("SITE")
    if missing:
        print(
            f"Error: missing required environment variable(s): {', '.join(missing)}",
            file=sys.stderr,
        )
        sys.exit(1)

    sites_dir = os.path.join(bench_dir, SITES_DIRNAME)
    if not os.path.isdir(sites_dir):
        print(
            f"Error: BENCH_DIR sites directory does not exist: {sites_dir}",
            file=sys.stderr,
        )
        sys.exit(1)

    return bench_dir, site, state_file, frappe_user


# Parse and validate the CLI subcommand (seed or teardown).
# Params: argv (list of CLI arguments, typically sys.argv).
# Returns: command string ("seed" or "teardown").
# Side effects: exits with status 1 and prints usage to stderr if invalid.
def parse_command(argv):
    expected_args = 3 if argv[1:2] == ["own"] else 2
    if len(argv) != expected_args or argv[1] not in VALID_COMMANDS:
        print("Usage: python seed.py seed|teardown|own <user>", file=sys.stderr)
        sys.exit(1)
    return argv[1]


# Build a valid PDF whose bytes differ on every call (a comment line after the end marker).
# Params: builders (module with make_pdf_bytes). Returns: bytes. Side effects: none.
def _unique_pdf_bytes(builders):
    return builders.make_pdf_bytes() + UNIQUE_PDF_TAIL.format(token=frappe.generate_hash(length=UNIQUE_TOKEN_LENGTH)).encode()


# Build a valid PNG whose pixel colour differs on every call.
# Params: none. Returns: bytes. Side effects: none.
def _unique_png_bytes():
    from io import BytesIO

    from PIL import Image

    colour = tuple(random.randrange(UNIQUE_COLOUR_RANGE) for _ in range(3))
    buffer = BytesIO()
    Image.new("RGB", UNIQUE_PNG_SIZE, colour).save(buffer, format="PNG")
    return buffer.getvalue()


# Create a throwaway lead, application form, two conversations, three inbound files, and upload_new.pdf.
# Params: state_file (str path to write created IDs), frappe_user (str Frappe username).
# Returns: None.
# Side effects: inserts Frappe docs, commits DB, writes state_file and upload_new.pdf, prints state JSON.
def seed(state_file, frappe_user):
    from paideia_crm.tests import builders as b

    frappe.set_user(frappe_user)
    email = LEAD_EMAIL_TEMPLATE.format(hash=frappe.generate_hash(length=LEAD_HASH_LENGTH))
    lead = b.make_lead(first_name=LEAD_FIRST_NAME, email=email)
    form = frappe.get_doc(
        {
            "doctype": APP_DOCTYPE,
            "email": lead.email,
            "crm_lead": lead.name,
            "university_preference": APP_UNIVERSITY,
            "current_step": APP_CURRENT_STEP,
            "form_status": APP_FORM_STATUS,
        }
    ).insert(ignore_permissions=True)
    lead.db_set(APP_LINK_FIELD, form.name)

    mine = b.make_conversation(
        lead.name, assigned_to=frappe_user, title=LEAD_CHAT_TITLE
    )
    # Frappe stores identical content once, so two seeds with the same bytes would share one
    # physical file and block each other's teardown. Every file gets its own bytes.
    pdf_bytes = _unique_pdf_bytes(b)
    pdf = b.make_inbound_media(mine, LEAD_PDF_NAME, pdf_bytes)
    png = b.make_inbound_media(mine, LEAD_PNG_NAME, _unique_png_bytes())

    other = b.make_conversation(
        None, assigned_to=frappe_user, title=OTHER_CHAT_TITLE
    )
    other_pdf = b.make_inbound_media(other, OTHER_PDF_NAME, _unique_pdf_bytes(b))

    frappe.db.commit()

    upload_pdf_path = os.path.join(SCRIPT_DIR, UPLOAD_PDF_FILENAME)
    with open(upload_pdf_path, "wb") as pdf_fh:
        pdf_fh.write(pdf_bytes)

    state = {
        "lead": lead.name,
        "form": form.name,
        "conversations": [mine, other],
        "attachments": [pdf, png, other_pdf],
    }
    state_dir = os.path.dirname(os.path.abspath(state_file))
    if state_dir:
        os.makedirs(state_dir, exist_ok=True)
    with open(state_file, "w", encoding="utf-8") as state_fh:
        json.dump(state, state_fh)

    print(json.dumps(state))


# Delete all throwaway records listed in state_file from the Frappe site.
# Params: state_file (str path to read previously seeded IDs), frappe_user (str Frappe username).
# Returns: None.
# Side effects: permanently deletes seeded Frappe docs and files, commits DB, prints confirmation.
def teardown(state_file, frappe_user):
    if not os.path.isfile(state_file):
        print(f"Error: state file not found: {state_file}", file=sys.stderr)
        sys.exit(1)

    with open(state_file, "r", encoding="utf-8") as state_fh:
        state = json.load(state_fh)

    frappe.set_user(frappe_user)
    urls = set()
    for conv in state["conversations"]:
        for msg in frappe.get_all(
            "Channel Message", filters={"conversation": conv}, pluck="name"
        ):
            urls.update(
                frappe.get_all(
                    "Channel Message Attachment",
                    filters={"parent": msg},
                    pluck="file_url",
                )
            )
            frappe.delete_doc(
                "Channel Message",
                msg,
                ignore_permissions=True,
                force=True,
                delete_permanently=True,
            )

    for name in frappe.get_all(
        "File",
        filters={
            "attached_to_doctype": ["in", [APP_DOCTYPE, "CRM Lead"]],
            "attached_to_name": ["in", [state["form"], state["lead"]]],
        },
        pluck="name",
    ):
        frappe.delete_doc(
            "File", name, ignore_permissions=True, force=True, delete_permanently=True
        )

    if urls:
        for name in frappe.get_all(
            "File", filters={"file_url": ["in", list(urls)]}, pluck="name"
        ):
            frappe.delete_doc(
                "File",
                name,
                ignore_permissions=True,
                force=True,
                delete_permanently=True,
            )

    handles, inboxes = set(), set()
    for conv in state["conversations"]:
        row = frappe.db.get_value(
            "Conversation", conv, ["channel_handle", "inbox"], as_dict=True
        )
        if row:
            handles.add(row.channel_handle)
            inboxes.add(row.inbox)
            frappe.delete_doc(
                "Conversation",
                conv,
                ignore_permissions=True,
                force=True,
                delete_permanently=True,
            )

    for doctype, names in (("Channel Handle", handles), ("Inbox", inboxes)):
        for name in names:
            if name and frappe.db.exists(doctype, name):
                frappe.delete_doc(
                    doctype,
                    name,
                    ignore_permissions=True,
                    force=True,
                    delete_permanently=True,
                )

    for doctype, name in ((APP_DOCTYPE, state["form"]), ("CRM Lead", state["lead"])):
        if frappe.db.exists(doctype, name):
            frappe.delete_doc(
                doctype,
                name,
                ignore_permissions=True,
                force=True,
                delete_permanently=True,
            )

    frappe.db.commit()
    print("torn down", state["lead"])


# Make `owner` the lead_owner of the seeded lead, so that user can open it (CRM limits non-admins to their own leads).
# Params: state_file (str path of the seed state), owner (str user name). Returns: None.
# Side effects: updates CRM Lead.lead_owner and commits.
def set_owner(state_file, owner):
    with open(state_file, "r", encoding="utf-8") as state_fh:
        lead = json.load(state_fh)["lead"]
    frappe.db.set_value("CRM Lead", lead, "lead_owner", owner)
    frappe.db.commit()
    print("owner of", lead, "is", owner)


# Run seed() with retry on transient MariaDB QueryDeadlockError from concurrent site activity.
# Params: state_file (str path to write created IDs), frappe_user (str Frappe username).
# Returns: None.
# Side effects: rolls back and retries seed() on QueryDeadlockError up to MAX_DEADLOCK_RETRIES.
def seed_with_retry(state_file, frappe_user):
    for attempt in range(1, MAX_DEADLOCK_RETRIES + 1):
        try:
            seed(state_file, frappe_user)
            return
        except frappe.QueryDeadlockError:
            frappe.db.rollback()
            if attempt == MAX_DEADLOCK_RETRIES:
                raise
            time.sleep(DEADLOCK_RETRY_DELAY_SECS)


# Entrypoint: validate config/CLI, initialize Frappe connection, and run seed or teardown.
# Params: none.
# Returns: None.
# Side effects: changes working directory to BENCH_DIR/sites, opens/closes Frappe connection.
def main():
    command = parse_command(sys.argv)
    bench_dir, site, state_file, frappe_user = load_config()
    sites_dir = os.path.join(bench_dir, SITES_DIRNAME)

    os.chdir(sites_dir)
    frappe.init(site=site, sites_path=".")
    frappe.connect()
    try:
        if command == "seed":
            seed_with_retry(state_file, frappe_user)
        elif command == "own":
            set_owner(state_file, sys.argv[2])
        else:
            teardown(state_file, frappe_user)
    finally:
        frappe.destroy()


if __name__ == "__main__":
    main()
