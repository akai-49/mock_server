"""Seed and tear down throwaway Sales Agents and students for the Agent portal documents check.

Usage:
    $BENCH_DIR/env/bin/python agent_seed.py seed|teardown|show

Required environment variables:
    BENCH_DIR              Path to the frappe-bench directory.
    SITE                   Frappe site name inside BENCH_DIR/sites.
    PICKER_USER_PASSWORD   Password to set on the two portal agent sign-ins (seed only).

Optional environment variables:
    AGENT_STATE_FILE       Path to the state JSON file (default: ./agent_state.json beside this script).

Local dev sites only: `seed` inserts and `teardown` permanently deletes CRM records and users.
"""

import json
import os
import sys
import time

import frappe

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
SITES_DIRNAME = "sites"
DEFAULT_STATE_FILENAME = "agent_state.json"
UPLOAD_PDF_FILENAME = "agent_upload.pdf"  # valid PDF the browser check uploads (a tail makes each upload unique)
ADMIN_USER = "Administrator"
VALID_COMMANDS = ("seed", "teardown", "show")
MAX_DEADLOCK_RETRIES = 10
DEADLOCK_RETRY_DELAY_SECS = 1.0
HASH_LENGTH = 6

AGENT_A_NAME = "Portal Check Agent A"
AGENT_B_NAME = "Portal Check Agent B"
STUDENT_WITH_FORM = "AgentStudentOne"
STUDENT_WITHOUT_FORM = "AgentStudentTwo"
STUDENT_OF_OTHER_AGENT = "OtherAgentStudent"
LEAD_EMAIL_TEMPLATE = "agent-check-{hash}@example.invalid"
APP_DOCTYPE = "Student Application Form"
APP_UNIVERSITY = "University of the West of Scotland"
APP_CURRENT_STEP = 8
APP_FORM_STATUS = "Submitted"
APP_LINK_FIELD = "paideia_application_ref"
DOCUMENT_FIELDS = (
    "document_passport",
    "document_qualification",
    "document_english",
    "document_cv",
    "document_reference",
)


# Read and validate the environment. Params: need_password (bool).
# Returns: tuple (bench_dir, site, state_file, password). Side effects: exits 1 with a message if invalid.
def load_config(need_password):
    bench_dir = os.environ.get("BENCH_DIR", "").strip()
    site = os.environ.get("SITE", "").strip()
    password = os.environ.get("PICKER_USER_PASSWORD", "")
    state_file = os.environ.get("AGENT_STATE_FILE", "").strip() or os.path.join(
        SCRIPT_DIR, DEFAULT_STATE_FILENAME
    )
    missing = [k for k, v in (("BENCH_DIR", bench_dir), ("SITE", site)) if not v]
    if need_password and not password:
        missing.append("PICKER_USER_PASSWORD")
    if missing:
        print(f"Error: missing required environment variable(s): {', '.join(missing)}", file=sys.stderr)
        sys.exit(1)
    return bench_dir, site, os.path.abspath(state_file), password


# Parse the CLI subcommand. Params: argv (list). Returns: the command string.
# Side effects: exits 1 and prints usage if invalid.
def parse_command(argv):
    if len(argv) != 2 or argv[1] not in VALID_COMMANDS:
        print("Usage: python agent_seed.py seed|teardown|show", file=sys.stderr)
        sys.exit(1)
    return argv[1]


# Create a lead for an agent, with an application form when `with_form` is true.
# Params: b (paideia_crm.tests.builders), first_name (str), agent (str Sales Agent name), with_form (bool).
# Returns: tuple (lead name, form name or None). Side effects: inserts CRM Lead and, optionally, a form.
def _student(b, first_name, agent, with_form):
    email = LEAD_EMAIL_TEMPLATE.format(hash=frappe.generate_hash(length=HASH_LENGTH))
    lead = b.make_lead(first_name=first_name, email=email, sales_agent=agent)
    if not with_form:
        return lead.name, None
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
    return lead.name, form.name


# Create a team, two portal agents (with passwords), three students and agent_upload.pdf.
# Params: state_file (str), password (str). Returns: None.
# Side effects: inserts docs, sets passwords, commits, writes state_file and agent_upload.pdf, prints state as JSON.
def seed(state_file, password):
    from frappe.utils.password import update_password

    from paideia_crm.tests import builders as b

    frappe.set_user(ADMIN_USER)
    team = b.make_team()
    agent_a = b.make_sales_agent(team=team.name, agent_name=AGENT_A_NAME)
    agent_b = b.make_sales_agent(team=team.name, agent_name=AGENT_B_NAME)
    for agent in (agent_a, agent_b):
        update_password(agent.user, password)

    a_lead, a_form = _student(b, STUDENT_WITH_FORM, agent_a.name, True)
    a_empty_lead, _ = _student(b, STUDENT_WITHOUT_FORM, agent_a.name, False)
    b_lead, b_form = _student(b, STUDENT_OF_OTHER_AGENT, agent_b.name, True)
    frappe.db.commit()

    with open(os.path.join(SCRIPT_DIR, UPLOAD_PDF_FILENAME), "wb") as pdf_fh:
        pdf_fh.write(b.make_pdf_bytes())

    state = {
        "team": team.name,
        "agents": [agent_a.name, agent_b.name],
        "users": {"a": agent_a.user, "b": agent_b.user},
        "leads": {"a": a_lead, "a_no_form": a_empty_lead, "b": b_lead},
        "forms": {"a": a_form, "b": b_form},
    }
    with open(state_file, "w", encoding="utf-8") as state_fh:
        json.dump(state, state_fh)
    print(json.dumps(state))


# Load the saved state. Params: state_file (str). Returns: dict. Side effects: exits 1 if missing.
def _load_state(state_file):
    if not os.path.isfile(state_file):
        print(f"Error: state file not found: {state_file}", file=sys.stderr)
        sys.exit(1)
    with open(state_file, "r", encoding="utf-8") as state_fh:
        return json.load(state_fh)


# Print what the staff side would see for agent A's student: document fields, who owns each file,
# and the Comments on the Lead. Params: state_file (str). Returns: None. Side effects: prints JSON.
def show(state_file):
    state = _load_state(state_file)
    form = frappe.get_doc(APP_DOCTYPE, state["forms"]["a"])
    files = frappe.get_all(
        "File",
        filters={
            "attached_to_doctype": ["in", ["CRM Lead", APP_DOCTYPE]],
            "attached_to_name": ["in", [state["leads"]["a"], form.name]],
        },
        fields=["attached_to_doctype", "owner", "is_private", "file_url"],
    )
    comments = frappe.get_all(
        "Comment",
        filters={"reference_doctype": "CRM Lead", "reference_name": state["leads"]["a"]},
        pluck="content",
    )
    print(
        json.dumps(
            {
                "documents": {f: form.get(f) for f in DOCUMENT_FIELDS},
                "files": files,
                "comments": comments,
                "other_student_documents": {
                    f: frappe.db.get_value(APP_DOCTYPE, state["forms"]["b"], f) for f in DOCUMENT_FIELDS
                },
            },
            default=str,
        )
    )


# Delete a document if it exists. Params: doctype (str), name (str). Returns: None.
# Side effects: permanently deletes the record.
def _delete(doctype, name):
    if name and frappe.db.exists(doctype, name):
        frappe.delete_doc(doctype, name, force=True, ignore_permissions=True, delete_permanently=True)


# Permanently delete everything `seed` created. Params: state_file (str). Returns: None.
# Side effects: deletes files, comments, forms, leads, agents, users, their contacts and the team; commits.
def teardown(state_file):
    state = _load_state(state_file)
    frappe.set_user(ADMIN_USER)
    leads = list(state["leads"].values())
    forms = [f for f in state["forms"].values() if f]
    for doctype, names in (("CRM Lead", leads), (APP_DOCTYPE, forms)):
        for name in names:
            for file_name in frappe.get_all(
                "File", filters={"attached_to_doctype": doctype, "attached_to_name": name}, pluck="name"
            ):
                _delete("File", file_name)
    for comment in frappe.get_all(
        "Comment", filters={"reference_doctype": "CRM Lead", "reference_name": ["in", leads]}, pluck="name"
    ):
        _delete("Comment", comment)
    for name in forms:
        _delete(APP_DOCTYPE, name)
    for name in leads:
        _delete("CRM Lead", name)
    for agent in state["agents"]:
        _delete("Sales Agent", agent)
    for user in state["users"].values():
        for contact in frappe.get_all(
            "Contact Email", filters={"parenttype": "Contact", "email_id": user}, pluck="parent"
        ):
            _delete("Contact", contact)
        _delete("User", user)
    _delete("MSuite Team", state["team"])
    frappe.db.commit()
    os.remove(state_file)
    upload_pdf = os.path.join(SCRIPT_DIR, UPLOAD_PDF_FILENAME)
    if os.path.isfile(upload_pdf):
        os.remove(upload_pdf)
    print("agent seed removed")


# Run `action()` again after a rollback when MariaDB reports a transient deadlock from other site activity.
# Params: action (callable). Returns: None. Side effects: up to MAX_DEADLOCK_RETRIES attempts.
def with_retry(action):
    for attempt in range(1, MAX_DEADLOCK_RETRIES + 1):
        try:
            action()
            return
        except frappe.QueryDeadlockError:
            frappe.db.rollback()
            if attempt == MAX_DEADLOCK_RETRIES:
                raise
            time.sleep(DEADLOCK_RETRY_DELAY_SECS)


# Entrypoint: validate config and CLI, connect to the site, run the command.
# Params: none. Returns: None. Side effects: changes directory to BENCH_DIR/sites and opens a Frappe connection.
def main():
    command = parse_command(sys.argv)
    bench_dir, site, state_file, password = load_config(command == "seed")
    os.chdir(os.path.join(bench_dir, SITES_DIRNAME))
    frappe.init(site=site, sites_path=".")
    frappe.connect()
    try:
        if command == "seed":
            with_retry(lambda: seed(state_file, password))
        elif command == "show":
            show(state_file)
        else:
            with_retry(lambda: teardown(state_file))
    finally:
        frappe.destroy()


if __name__ == "__main__":
    main()
