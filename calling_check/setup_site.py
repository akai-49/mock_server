"""Prepare a local MSuite site for the Calls page with practice calls, or put its settings back.

Run it from the bench's `sites` folder with the bench's Python. See README.md. It works only on a site of this
computer. It makes the application's user, shares one number with it, opens the calling hours, points the site to
voice-backend-stub.js, and writes `.env` beside this file. `--undo` puts the site's settings back and disables the user.
"""

import argparse
import json
import secrets
from pathlib import Path
from urllib.parse import urlsplit

import frappe
from frappe.installer import update_site_config
from frappe.utils.password import get_decrypted_password

HERE = Path(__file__).resolve().parent
ENV_FILE = HERE / ".env"
BACKUP_FILE = HERE / ".site-backup.json"
ROLE = "AI Calling API"
NUMBER = "AI Calling Number Setup"
SETTINGS = "MSuite Settings"
HOURS_KEY = "ai_calling_external_calling_hours"
ALWAYS = {"start": "00:00", "end": "23:59", "days": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]}


def get_credentials(user: str) -> tuple[str, str]:
    """Make the application's user if needed, enable it, and give it a new secret. Return its key and secret."""
    if frappe.db.exists("User", user):
        doc = frappe.get_doc("User", user)
    else:
        doc = frappe.new_doc("User")
        doc.update({"email": user, "first_name": "Calling test application", "send_welcome_email": 0})
        doc.append("roles", {"role": ROLE})
    if [row.role for row in doc.roles] != [ROLE]:
        frappe.throw(f"{user} must have only the role {ROLE}")
    doc.enabled = 1
    doc.api_key = doc.api_key or secrets.token_hex(8)
    doc.api_secret = secret = secrets.token_hex(16)
    doc.save(ignore_permissions=True)
    return doc.api_key, secret


def set_up(args: argparse.Namespace) -> None:
    """Change the site, keep the old settings in `.site-backup.json`, and write `.env`."""
    assistant = frappe.db.get_value(
        "AI Calling Assistant Config", args.assistant, ["call_type", "is_active", "organization"], as_dict=True
    )
    number = frappe.db.get_value(NUMBER, args.number, ["organization", "external_api_user"], as_dict=True)
    if not number:
        frappe.throw(f"There is no {NUMBER} {args.number}")
    if number.external_api_user not in (None, "", args.user):
        frappe.throw(f"{args.number} belongs to {number.external_api_user}")
    if not assistant or assistant.call_type != "Outbound" or not assistant.is_active:
        frappe.throw(f"{args.assistant} is no active Outbound assistant")
    if assistant.organization and assistant.organization != number.organization:
        frappe.throw("The assistant and the number have different organisations")

    if not BACKUP_FILE.exists():  # a second run must not save the practice settings as the old ones
        old = {
            "site": args.site,
            "user": args.user,
            "number": args.number,
            "provider_url": frappe.db.get_single_value(SETTINGS, "provider_url"),
            "hours": frappe.conf.get(HOURS_KEY),
        }
        BACKUP_FILE.write_text(json.dumps(old, indent=1))
    key, secret = get_credentials(args.user)
    frappe.db.set_value(NUMBER, args.number, "external_api_user", args.user)
    # not saved as a document: that could ask the provider
    frappe.db.set_single_value(SETTINGS, "provider_url", f"http://127.0.0.1:{args.stub_port}")
    update_site_config(HOURS_KEY, ALWAYS, validate=False)
    frappe.db.commit()

    provider_secret = get_decrypted_password(SETTINGS, SETTINGS, "api_secret", raise_exception=False)
    values = {
        "CALL_SITE_URL": args.site_url,
        "CALL_API_KEY": key,
        "CALL_API_SECRET": secret,
        "CALL_FROM_NUMBER": args.number,
        "CALL_ASSISTANT": args.assistant,
        "ALLOWED_PHONES": args.phones,
        "CALL_WEBHOOK_SECRET": "",
        "VOICE_STUB_PORT": args.stub_port,
        "PROVIDER_KEY": frappe.db.get_single_value(SETTINGS, "api_key") or "",
        "PROVIDER_SECRET": provider_secret or "",
    }
    ENV_FILE.touch(mode=0o600)
    ENV_FILE.write_text("".join(f"{name}={value}\n" for name, value in values.items()))
    print(f"{args.site} is ready. The settings are in {ENV_FILE}.")


def undo() -> None:
    """Put the settings in `.site-backup.json` back, take the number from the user, and disable the user."""
    old = json.loads(BACKUP_FILE.read_text())
    frappe.db.set_single_value(SETTINGS, "provider_url", old["provider_url"])
    if frappe.db.get_value(NUMBER, old["number"], "external_api_user") == old["user"]:
        frappe.db.set_value(NUMBER, old["number"], "external_api_user", None)
    frappe.db.set_value("User", old["user"], "enabled", 0)
    update_site_config(HOURS_KEY, old["hours"] if old["hours"] is not None else "None", validate=False)
    frappe.db.commit()
    frappe.clear_cache()
    BACKUP_FILE.unlink()
    print(f"{old['site']} has its old provider address and calling hours again.")


def main() -> None:
    """Read the command line, connect to the site and do the work."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--undo", action="store_true")
    parser.add_argument("--site-url", help="the site's address, for example http://<site>.localhost:<port>")
    parser.add_argument("--user", help="email of the application's user")
    parser.add_argument("--number", help="the number that calls, as in AI Calling Number Setup")
    parser.add_argument("--assistant", help="ID of an active Outbound assistant")
    parser.add_argument("--phones", help="numbers that may be called, separated by commas")
    parser.add_argument("--stub-port", help="port of voice-backend-stub.js")
    args = parser.parse_args()
    if args.undo:
        if not BACKUP_FILE.exists():
            parser.error("there is nothing to undo")
        args.site = json.loads(BACKUP_FILE.read_text())["site"]
    else:
        if missing := [name for name, value in vars(args).items() if value is None]:
            parser.error(f"missing: {', '.join(missing)}")
        args.site = urlsplit(args.site_url).hostname or ""
    if not args.site.endswith(".localhost"):
        parser.error("this script is only for a site on this computer, with a name that ends in .localhost")
    frappe.init(args.site)
    frappe.connect()
    try:
        undo() if args.undo else set_up(args)
        frappe.clear_cache()
    finally:
        frappe.destroy()


if __name__ == "__main__":
    main()
