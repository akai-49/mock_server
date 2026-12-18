"""Deterministic synthetic data generator for Comments Phase 2 load testing.

Run from the bench's ``sites`` directory using the bench Python:
    ../env/bin/python /path/to/generate.py --site loadtest.localhost --bench-path /path/to/frappe-bench

Refuses any site other than ``loadtest.localhost``.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import random
import sys
from pathlib import Path

from guard import ALLOWED_SITE, assert_allowed_site

DEFAULT_BENCH_PATH = "/Users/abhishek/Frappe/lemnia_client/frappe-bench"
AGENT_EMAIL = "lt_agent@loadtest.invalid"
TEAM_VISIBLE = "LT Team Visible"
TEAM_HIDDEN = "LT Team Hidden"
SEARCH_NEEDLE = "loadtest_needle"

_MSG_FIELDS = [
	"name",
	"creation",
	"modified",
	"modified_by",
	"owner",
	"docstatus",
	"conversation",
	"inbox",
	"channel_type",
	"channel_handle",
	"direction",
	"content_type",
	"status",
	"text_content",
	"platform_message_id",
	"reply_to_platform_id",
	"parent_post_id",
	"parent_comment_id",
	"platform_timestamp",
	"sender_type",
	"sender_user",
	"sender_name",
	"is_hidden",
	"platform_payload",
]

_CONV_FIELDS = [
	"name",
	"creation",
	"modified",
	"modified_by",
	"owner",
	"docstatus",
	"title",
	"inbox",
	"channel_type",
	"channel_handle",
	"status",
	"source",
	"assigned_to",
	"customer_name",
	"platform_thread_id",
	"is_inbox_visible",
]

_HANDLE_FIELDS = [
	"name",
	"creation",
	"modified",
	"modified_by",
	"owner",
	"docstatus",
	"channel_type",
	"platform_handle",
	"display_name",
	"profile_picture_url",
]


def _noop(*_args, **_kwargs):
	return None


def patch_side_effects(frappe_mod) -> None:
	"""Disable background jobs, realtime pushes, and outbound HTTP."""
	frappe_mod.enqueue = _noop
	frappe_mod.enqueue_doc = _noop
	frappe_mod.publish_realtime = _noop

	try:
		import requests  # type: ignore

		requests.Session.request = _noop
		requests.get = _noop
		requests.post = _noop
		requests.put = _noop
		requests.delete = _noop
	except ImportError:
		pass

	import urllib.request

	urllib.request.urlopen = _noop


def _ensure_plan_enabled(frappe_mod) -> None:
	"""Ensure MSuite Settings.plan_data enables inbox comment channels on loadtest."""
	plan = {
		"plan_name": "LoadTest",
		"products": ["INBOX", "SOCIAL"],
		"features": {
			"inbox": {"enabled": True, "limit": None},
			"inbox_facebook": {"enabled": True, "limit": None},
			"inbox_instagram": {"enabled": True, "limit": None},
		},
	}
	frappe_mod.db.set_single_value("MSuite Settings", "plan_data", json.dumps(plan))
	frappe_mod.db.commit()


def _reset_generated_data(frappe_mod) -> None:
	"""Delete only records created by this generator or measure.py's webhook."""
	print("Resetting previously generated load-test data...")
	frappe_mod.db.sql(
		"DELETE FROM `tabChannel Message` WHERE name LIKE 'LT-MSG-%' OR platform_message_id LIKE 'lt_wh_%'"
	)
	frappe_mod.db.sql(
		"DELETE FROM `tabConversation` WHERE name LIKE 'LT-CONV-%' OR platform_thread_id LIKE 'lt_post_%'"
	)
	frappe_mod.db.sql(
		"DELETE FROM `tabChannel Handle` WHERE name LIKE 'LT-HDL-%' OR platform_handle LIKE 'lt_wh_%'"
	)
	frappe_mod.db.sql("DELETE FROM `tabInbox` WHERE name LIKE 'LT Inbox %'")
	frappe_mod.db.sql("DELETE FROM `tabSocial Account` WHERE account_id LIKE 'lt_acc_%'")
	frappe_mod.db.sql("DELETE FROM `tabHD Team Member` WHERE parent LIKE 'LT Team %'")
	frappe_mod.db.sql("DELETE FROM `tabHD Team` WHERE name LIKE 'LT Team %'")
	if frappe_mod.db.exists("User", AGENT_EMAIL):
		frappe_mod.delete_doc("User", AGENT_EMAIL, ignore_permissions=True, force=True)
	frappe_mod.db.commit()
	print("Reset complete.")


def _ensure_agent_and_teams(frappe_mod) -> None:
	"""Create the restricted non-admin Inbox Agent and two HD Teams."""
	if not frappe_mod.db.exists("User", AGENT_EMAIL):
		user = frappe_mod.get_doc(
			{
				"doctype": "User",
				"email": AGENT_EMAIL,
				"first_name": "LoadTest",
				"last_name": "Agent",
				"enabled": 1,
				"user_type": "System User",
				"send_welcome_email": 0,
				"roles": [
					{"role": "Inbox Agent"},
					{"role": "Inbox User"},
				],
			}
		)
		user.insert(ignore_permissions=True)

	if not frappe_mod.db.exists("HD Team", TEAM_VISIBLE):
		frappe_mod.get_doc(
			{
				"doctype": "HD Team",
				"team_name": TEAM_VISIBLE,
				"users": [{"user": AGENT_EMAIL}],
			}
		).insert(ignore_permissions=True)

	if not frappe_mod.db.exists("HD Team", TEAM_HIDDEN):
		frappe_mod.get_doc(
			{
				"doctype": "HD Team",
				"team_name": TEAM_HIDDEN,
				"users": [{"user": "Administrator"}],
			}
		).insert(ignore_permissions=True)

	frappe_mod.db.commit()


def _create_accounts_and_inboxes(frappe_mod, num_inboxes: int) -> list[dict]:
	"""Create synthetic Social Accounts and Comment Inboxes."""
	inboxes: list[dict] = []
	templates = [
		("Facebook", "Facebook Comment", "All Members", None),
		("Instagram", "Instagram Comment", "All Members", None),
		("Facebook", "Facebook Comment", "Team Only", TEAM_HIDDEN),
		("Instagram", "Instagram Comment", "Assigned Only", None),
	]

	for i in range(num_inboxes):
		platform, channel_type, visibility, team = templates[i % len(templates)]
		acc_id = f"lt_acc_{platform.lower()[:2]}_{i}"
		acc_name = f"LT {platform} Account {i}"

		sa_name = frappe_mod.db.get_value("Social Account", {"account_id": acc_id}, "name")
		if not sa_name:
			sa = frappe_mod.get_doc(
				{
					"doctype": "Social Account",
					"platform": platform,
					"account_id": acc_id,
					"account_name": acc_name,
					"account_handle": f"@lt_{platform.lower()[:2]}_{i}",
					"status": "Active",
					"access_token": f"lt_dummy_token_{i}",
				}
			)
			sa.insert(ignore_permissions=True)
			sa_name = sa.name

		inbox_name = f"LT Inbox {i} {channel_type}"
		if not frappe_mod.db.exists("Inbox", inbox_name):
			inbox_doc = frappe_mod.get_doc(
				{
					"doctype": "Inbox",
					"inbox_name": inbox_name,
					"channel_type": channel_type,
					"status": "Active",
					"visibility": visibility,
					"default_team": team,
					"social_account": sa_name,
				}
			)
			inbox_doc.insert(ignore_permissions=True)

		inboxes.append(
			{
				"name": inbox_name,
				"channel_type": channel_type,
				"visibility": visibility,
				"social_account": sa_name,
				"account_id": acc_id,
			}
		)

	frappe_mod.db.commit()
	return inboxes


def _create_handles(frappe_mod, inboxes: list[dict], handle_count: int, now_str: str) -> dict[str, list[tuple[str, str]]]:
	"""Bulk-insert synthetic Channel Handles per channel type."""
	channel_types = sorted({ib["channel_type"] for ib in inboxes})
	handles_by_channel: dict[str, list[tuple[str, str]]] = {ct: [] for ct in channel_types}
	rows = []
	idx = 0

	for ct in channel_types:
		for h in range(handle_count):
			idx += 1
			name = f"LT-HDL-{idx:06d}"
			plat_handle = f"lt_handle_{ct[:2].lower()}_{h:05d}"
			display_name = f"LoadTest Commenter {idx:05d}"
			rows.append(
				(
					name,
					now_str,
					now_str,
					"Administrator",
					"Administrator",
					0,
					ct,
					plat_handle,
					display_name,
					"",
				)
			)
			handles_by_channel[ct].append((name, display_name))

	frappe_mod.db.bulk_insert("Channel Handle", _HANDLE_FIELDS, rows, chunk_size=5000)
	frappe_mod.db.commit()
	return handles_by_channel


def _allocate_comments_per_post(
	total_comments: int, total_posts: int, big_post_comments: int, rng: random.Random
) -> list[int]:
	"""Return a list of comment counts per post summing to total_comments."""
	if total_posts < 1:
		raise ValueError("--posts must be >= 1")
	if big_post_comments > total_comments:
		raise ValueError("--big-post cannot exceed --comments")
	if total_posts == 1:
		return [total_comments]

	remaining = total_comments - big_post_comments
	other_posts = total_posts - 1
	base, extra = divmod(remaining, other_posts)
	counts = [big_post_comments] + [base + (1 if i < extra else 0) for i in range(other_posts)]
	# Add slight deterministic variance across non-big posts while preserving exact sum.
	if other_posts >= 2 and base >= 4:
		for i in range(1, other_posts, 2):
			delta = rng.randint(0, max(1, base // 4))
			counts[i] += delta
			counts[i + 1] -= delta
	return counts


def generate_data(args: argparse.Namespace) -> None:
	"""Connect to loadtest.localhost and populate synthetic comment data."""
	site = assert_allowed_site(args.site)
	bench_sites = Path(args.bench_path).resolve() / "sites"
	if not bench_sites.is_dir():
		raise FileNotFoundError(f"Bench sites directory not found: {bench_sites}")

	os.chdir(bench_sites)
	if str(bench_sites) not in sys.path:
		sys.path.insert(0, str(bench_sites))

	import frappe  # noqa: PLC0415

	frappe.init(site=site)
	frappe.connect()
	patch_side_effects(frappe)

	try:
		if args.reset:
			_reset_generated_data(frappe)

		_ensure_plan_enabled(frappe)
		_ensure_agent_and_teams(frappe)
		inboxes = _create_accounts_and_inboxes(frappe, max(2, args.inboxes))

		rng = random.Random(args.seed)
		now_dt = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None, microsecond=0)
		now_str = now_dt.strftime("%Y-%m-%d %H:%M:%S")
		year_start = now_dt - dt.timedelta(days=365)

		handle_pool_size = min(max(args.posts * 2, 50), 2000)
		handles_by_channel = _create_handles(frappe, inboxes, handle_pool_size, now_str)

		post_counts = _allocate_comments_per_post(args.comments, args.posts, args.big_post, rng)

		conv_rows = []
		msg_rows = []
		conv_idx = 0
		msg_idx = 0
		batch_size = args.batch_size

		def flush_convs():
			if conv_rows:
				frappe.db.bulk_insert("Conversation", _CONV_FIELDS, conv_rows, chunk_size=5000)
				conv_rows.clear()

		def flush_msgs():
			if msg_rows:
				frappe.db.bulk_insert("Channel Message", _MSG_FIELDS, msg_rows, chunk_size=5000)
				msg_rows.clear()

		for p_idx, count_for_post in enumerate(post_counts):
			if count_for_post <= 0:
				continue
			# Post 0 (the big post) always goes into Inbox 0 (All Members) so both
			# Administrator and the restricted agent can measure it.
			inbox = inboxes[0] if p_idx == 0 else inboxes[p_idx % len(inboxes)]
			ct = inbox["channel_type"]
			post_id = f"{inbox['account_id']}_lt_post_{p_idx:06d}"
			pool = handles_by_channel[ct]

			# One conversation per commenter per post, as ingest creates them.
			num_convs = max(1, count_for_post // args.per_conversation)
			post_convs: list[tuple[str, str, str]] = []
			for c_i in range(num_convs):
				conv_idx += 1
				conv_name = f"LT-CONV-{conv_idx:07d}"
				handle_name, display_name = pool[(p_idx * 17 + c_i) % len(pool)]
				assigned_to = ""
				if inbox["visibility"] == "Assigned Only":
					assigned_to = AGENT_EMAIL if (c_i % 5 == 0) else "Administrator"
				conv_rows.append(
					(
						conv_name,
						now_str,
						now_str,
						"Administrator",
						"Administrator",
						0,
						f"{display_name} ({ct})",
						inbox["name"],
						ct,
						handle_name,
						"Open",
						"Organic",
						assigned_to,
						display_name,
						post_id,
						1,
					)
				)
				post_convs.append((conv_name, handle_name, display_name))
				if len(conv_rows) >= batch_size:
					flush_convs()
					frappe.db.commit()

			generated_for_post = 0
			while generated_for_post < count_for_post:
				conv_name, handle_name, display_name = post_convs[generated_for_post % num_convs]
				msg_idx += 1
				generated_for_post += 1

				offset_sec = rng.randint(0, 365 * 86400 - 3600)
				ts_dt = year_start + dt.timedelta(seconds=offset_sec)
				ts_str = ts_dt.strftime("%Y-%m-%d %H:%M:%S")
				pm_id = f"lt_cm_{msg_idx:08d}"
				has_needle = (msg_idx % 20) == 0
				text = (
					f"Synthetic comment {msg_idx} {SEARCH_NEEDLE} on {post_id}"
					if has_needle
					else f"Synthetic comment {msg_idx} on {post_id}"
				)
				payload = json.dumps(
					{
						"change_value": {"comment_id": pm_id, "post_id": post_id, "message": text},
						"post_id": post_id,
						"parent_comment_id": "",
						"our_id": inbox["account_id"],
					}
				)
				msg_rows.append(
					(
						f"LT-MSG-{msg_idx:08d}",
						now_str,
						now_str,
						"Administrator",
						"Administrator",
						0,
						conv_name,
						inbox["name"],
						ct,
						handle_name,
						"Inbound",
						"text",
						"received",
						text,
						pm_id,
						"",
						post_id,
						"",
						ts_str,
						"Customer",
						"",
						display_name,
						0,
						payload,
					)
				)

				if generated_for_post < count_for_post and rng.random() < args.reply_ratio:
					msg_idx += 1
					generated_for_post += 1
					reply_ts = (ts_dt + dt.timedelta(seconds=rng.randint(30, 3600))).strftime(
						"%Y-%m-%d %H:%M:%S"
					)
					reply_pm_id = f"lt_cm_{msg_idx:08d}"
					reply_text = f"Synthetic agent reply {msg_idx} to {pm_id}"
					reply_payload = json.dumps(
						{
							"change_value": {
								"comment_id": reply_pm_id,
								"post_id": post_id,
								"message": reply_text,
							},
							"post_id": post_id,
							"parent_comment_id": pm_id,
							"our_id": inbox["account_id"],
						}
					)
					msg_rows.append(
						(
							f"LT-MSG-{msg_idx:08d}",
							now_str,
							now_str,
							"Administrator",
							"Administrator",
							0,
							conv_name,
							inbox["name"],
							ct,
							handle_name,
							"Outbound",
							"text",
							"sent",
							reply_text,
							reply_pm_id,
							pm_id,
							post_id,
							pm_id,
							reply_ts,
							"Agent",
							"Administrator",
							"Administrator",
							0,
							reply_payload,
						)
					)

				if len(msg_rows) >= batch_size:
					flush_convs()
					flush_msgs()
					frappe.db.commit()

			if (p_idx + 1) % 100 == 0 or p_idx == 0:
				print(f"Progress: post {p_idx + 1}/{len(post_counts)}, messages={msg_idx}")

		flush_convs()
		flush_msgs()
		frappe.db.commit()
		print(
			f"Done on {site}: posts={len(post_counts)}, conversations={conv_idx}, "
			f"channel_messages={msg_idx}, big_post={post_counts[0]}"
		)
	finally:
		frappe.destroy()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
	parser = argparse.ArgumentParser(description="Generate synthetic comments load-test data.")
	parser.add_argument("--site", default=ALLOWED_SITE, help="Target Frappe site (must be loadtest.localhost)")
	parser.add_argument("--bench-path", default=DEFAULT_BENCH_PATH, help="Path to frappe-bench")
	parser.add_argument("--posts", type=int, default=1000, help="Number of posts (default: 1000)")
	parser.add_argument("--comments", type=int, default=1000000, help="Total comments (default: 1000000)")
	parser.add_argument("--big-post", type=int, default=200000, help="Comments on one big post (default: 200000)")
	parser.add_argument("--inboxes", type=int, default=4, help="Number of comment inboxes (default: 4)")
	parser.add_argument(
		"--reply-ratio", type=float, default=0.25, help="Share of inbound comments with an outbound reply"
	)
	parser.add_argument("--seed", type=int, default=42, help="Random seed (default: 42)")
	parser.add_argument(
		"--per-conversation", type=int, default=3, help="Average comments in one conversation"
	)
	parser.add_argument("--batch-size", type=int, default=10000, help="Batch size for bulk_insert commits")
	parser.add_argument("--reset", action="store_true", help="Delete previously generated LT-* records first")
	return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
	args = parse_args(argv)
	assert_allowed_site(args.site)
	generate_data(args)
	return 0


if __name__ == "__main__":
	raise SystemExit(main())
