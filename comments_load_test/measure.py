"""Baseline performance measurement and SQL EXPLAIN tool for Comments Phase 2.

Run from the bench's ``sites`` directory using the bench Python:
    ../env/bin/python /path/to/measure.py --site loadtest.localhost --bench-path /path/to/frappe-bench --runs 5 --out report.md

Refuses any site other than ``loadtest.localhost``.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import statistics
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

from guard import ALLOWED_SITE, assert_allowed_site

DEFAULT_BENCH_PATH = "/Users/abhishek/Frappe/lemnia_client/frappe-bench"
DEFAULT_OUT = "/Users/abhishek/Frappe/docs/comments-load-test.md"
AGENT_EMAIL = "lt_agent@loadtest.invalid"
SEARCH_NEEDLE = "loadtest_needle"

HANDLER_READ_KEYS = (
	"Handler_read_first",
	"Handler_read_key",
	"Handler_read_next",
	"Handler_read_prev",
	"Handler_read_rnd",
	"Handler_read_rnd_next",
)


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


@dataclass
class CapturedQuery:
	sql: str
	values: object
	duration_ms: float


@dataclass
class BenchmarkResult:
	label: str
	user: str
	runs_ms: list[float]
	median_ms: float
	p95_ms: float
	runs_rows_read: list[int]
	median_rows_read: float
	median_handler_deltas: dict[str, float]
	result_count: int
	captured_queries: list[CapturedQuery]
	explains: list[tuple[CapturedQuery, list[dict] | str]]


def diff_handler_status(before: dict[str, int], after: dict[str, int]) -> dict[str, int]:
	"""Return non-negative per-handler deltas between two SHOW SESSION STATUS snapshots."""
	keys = sorted(set(before) | set(after))
	return {k: max(0, int(after.get(k, 0)) - int(before.get(k, 0))) for k in keys}


def sum_rows_read(delta: dict[str, int]) -> int:
	"""Sum the six MariaDB Handler_read_* counters representing total rows read."""
	return sum(int(delta.get(k, 0)) for k in HANDLER_READ_KEYS)


def _read_handler_status(frappe_mod) -> dict[str, int]:
	"""Read Handler_read* and write counters from the current frappe.db session."""
	rows = frappe_mod.db.sql(
		"""
		SHOW SESSION STATUS
		WHERE Variable_name LIKE 'Handler_read%'
		   OR Variable_name IN ('Handler_tmp_write', 'Handler_write')
		"""
	)
	return {str(name): int(val) for name, val in rows}


def _percentile(sorted_vals: list[float], pct: float) -> float:
	if not sorted_vals:
		return 0.0
	idx = min(len(sorted_vals) - 1, max(0, math.ceil(pct * len(sorted_vals)) - 1))
	return sorted_vals[idx]


def _ensure_non_empty(label: str, user: str, res) -> int:
	"""Fail loudly if a measured call returns nothing."""
	if res is None:
		raise RuntimeError(f"Measurement failed: {label} ({user}) returned None")
	if isinstance(res, dict):
		if "posts" in res:
			cnt = len(res["posts"])
			if cnt == 0:
				raise RuntimeError(f"Measurement failed: {label} ({user}) returned 0 posts")
			return cnt
		if "comments" in res:
			cnt = len(res["comments"])
			if cnt == 0:
				raise RuntimeError(f"Measurement failed: {label} ({user}) returned 0 comments")
			return cnt
		if "processed" in res:
			if int(res["processed"]) < 1:
				raise RuntimeError(f"Measurement failed: {label} ({user}) processed={res['processed']}")
			return int(res["processed"])
		if not res:
			raise RuntimeError(f"Measurement failed: {label} ({user}) returned empty dict")
		return len(res)
	if isinstance(res, list):
		if len(res) == 0:
			raise RuntimeError(f"Measurement failed: {label} ({user}) returned empty list")
		return len(res)
	return 1


def _run_with_sql_capture(frappe_mod, fn) -> tuple[object, list[CapturedQuery]]:
	"""Execute fn() once while recording all frappe.db.sql calls."""
	captured: list[CapturedQuery] = []
	orig_sql = frappe_mod.db.sql

	def wrapped_sql(query, *args, **kwargs):
		t0 = time.perf_counter()
		values = args[0] if args else kwargs.get("values")
		try:
			return orig_sql(query, *args, **kwargs)
		finally:
			elapsed = (time.perf_counter() - t0) * 1000.0
			captured.append(CapturedQuery(sql=str(query), values=values, duration_ms=elapsed))

	frappe_mod.db.sql = wrapped_sql
	try:
		res = fn()
	finally:
		frappe_mod.db.sql = orig_sql
	return res, captured


def _explain_slow_queries(frappe_mod, queries: list[CapturedQuery], top_n: int = 2) -> list[tuple[CapturedQuery, list[dict] | str]]:
	"""Run EXPLAIN on the slowest SELECT queries from a captured trace."""
	selects = [
		q
		for q in queries
		if q.sql.lstrip().upper().startswith("SELECT")
		and "INFORMATION_SCHEMA" not in q.sql.upper()
	]
	selects.sort(key=lambda q: q.duration_ms, reverse=True)
	seen_sql: set[str] = set()
	out: list[tuple[CapturedQuery, list[dict] | str]] = []
	for q in selects:
		norm = " ".join(q.sql.split())
		if norm in seen_sql:
			continue
		seen_sql.add(norm)
		try:
			plan = frappe_mod.db.sql(f"EXPLAIN {q.sql}", q.values, as_dict=True)
			out.append((q, plan))
		except Exception as exc:
			out.append((q, f"EXPLAIN failed: {exc}"))
		if len(out) >= top_n:
			break
	return out


def _measure_case(
	frappe_mod,
	label: str,
	user: str,
	fn,
	runs: int,
) -> BenchmarkResult:
	"""Run fn() `runs` times as `user`, then once more with SQL capture + EXPLAIN."""
	timings: list[float] = []
	rows_read_runs: list[int] = []
	handler_deltas: list[dict[str, int]] = []
	last_count = 0
	prev_user = frappe_mod.session.user
	try:
		frappe_mod.set_user(user)
		for _ in range(runs):
			if hasattr(frappe_mod.local, "_inbox_vis_cache"):
				frappe_mod.local._inbox_vis_cache = {}
			before_status = _read_handler_status(frappe_mod)
			t0 = time.perf_counter()
			res = fn()
			elapsed_ms = (time.perf_counter() - t0) * 1000.0
			after_status = _read_handler_status(frappe_mod)
			last_count = _ensure_non_empty(label, user, res)
			delta = diff_handler_status(before_status, after_status)
			handler_deltas.append(delta)
			rows_read_runs.append(sum_rows_read(delta))
			timings.append(elapsed_ms)

		if hasattr(frappe_mod.local, "_inbox_vis_cache"):
			frappe_mod.local._inbox_vis_cache = {}
		cap_res, captured = _run_with_sql_capture(frappe_mod, fn)
		_ensure_non_empty(label, user, cap_res)
		explains = _explain_slow_queries(frappe_mod, captured, top_n=2)
	finally:
		frappe_mod.set_user(prev_user)

	sorted_t = sorted(timings)
	all_handler_keys = sorted({k for d in handler_deltas for k in d})
	median_handlers = {
		k: float(statistics.median(d.get(k, 0) for d in handler_deltas))
		for k in all_handler_keys
	}
	return BenchmarkResult(
		label=label,
		user=user,
		runs_ms=timings,
		median_ms=statistics.median(sorted_t),
		p95_ms=_percentile(sorted_t, 0.95),
		runs_rows_read=rows_read_runs,
		median_rows_read=float(statistics.median(rows_read_runs)),
		median_handler_deltas=median_handlers,
		result_count=last_count,
		captured_queries=captured,
		explains=explains,
	)


def _discover_targets(frappe_mod) -> dict:
	"""Find big post, small post, reply conversation, and safe offsets."""
	if not frappe_mod.db.exists("User", AGENT_EMAIL):
		raise RuntimeError(f"Restricted agent {AGENT_EMAIL} not found. Run generate.py first.")

	visible_inbox = "LT Inbox 0 Facebook Comment"
	if not frappe_mod.db.exists("Inbox", visible_inbox):
		raise RuntimeError(f"Expected inbox {visible_inbox!r} not found. Run generate.py first.")

	post_counts = frappe_mod.db.sql(
		"""
		SELECT parent_post_id, COUNT(*) AS cnt
		FROM `tabChannel Message`
		WHERE inbox = %s AND parent_post_id IS NOT NULL AND parent_post_id != ''
		GROUP BY parent_post_id
		ORDER BY cnt DESC
		""",
		(visible_inbox,),
		as_dict=True,
	)
	if len(post_counts) < 2:
		raise RuntimeError(
			f"Need at least 2 posts in {visible_inbox!r} (got {len(post_counts)}). Run generate.py with --posts >= 5."
		)

	big_post = post_counts[0]
	small_post = post_counts[-1]

	reply_conv = frappe_mod.db.sql(
		"""
		SELECT cm.conversation
		FROM `tabChannel Message` cm
		WHERE cm.inbox = %s AND cm.direction = 'Outbound'
		LIMIT 1
		""",
		(visible_inbox,),
		pluck=True,
	)
	if not reply_conv:
		raise RuntimeError("No outbound reply conversation found in visible inbox.")

	# Count top-level comments visible to the restricted agent so deep offset is non-empty for both users.
	from msuite_inbox.inbox.services.visibility import visibility_filter_spec

	spec = visibility_filter_spec(AGENT_EMAIL)
	vis_inboxes = spec["visible_inboxes"] if spec else [visible_inbox]
	agent_top_level = frappe_mod.db.sql(
		"""
		SELECT COUNT(*)
		FROM `tabChannel Message`
		WHERE inbox IN %s
		  AND (reply_to_platform_id IS NULL OR reply_to_platform_id = '')
		""",
		(tuple(vis_inboxes),),
	)[0][0]
	if agent_top_level < 20:
		raise RuntimeError(f"Too few top-level comments ({agent_top_level}) for deep offset test.")

	sa_row = frappe_mod.db.get_value(
		"Inbox", visible_inbox, ["social_account"], as_dict=True
	)
	acc_id = frappe_mod.db.get_value("Social Account", sa_row["social_account"], "account_id")

	big_deep_offset = min(50000, max(1, int(big_post["cnt"]) // 2))
	big_deep_row = frappe_mod.db.sql(
		"""
		SELECT platform_timestamp, name
		FROM `tabChannel Message`
		WHERE inbox = %s
		  AND parent_post_id = %s
		  AND (reply_to_platform_id IS NULL OR reply_to_platform_id = '')
		  AND (status IS NULL OR status != 'failed')
		  AND direction IN ('Inbound', 'Outbound')
		ORDER BY platform_timestamp DESC, name DESC
		LIMIT 1 OFFSET %s
		""",
		(visible_inbox, big_post["parent_post_id"], big_deep_offset),
		as_dict=True,
	)
	if not big_deep_row:
		raise RuntimeError("Could not find deep cursor row on big post.")

	return {
		"visible_inbox": visible_inbox,
		"big_post_id": big_post["parent_post_id"],
		"big_post_cnt": int(big_post["cnt"]),
		"small_post_id": small_post["parent_post_id"],
		"small_post_cnt": int(small_post["cnt"]),
		"reply_conv": reply_conv[0],
		"deep_dashboard_start": min(10000, max(10, int(agent_top_level) // 2)),
		"fb_account_id": acc_id,
		"big_deep_offset": big_deep_offset,
		"big_deep_before_at": str(big_deep_row[0]["platform_timestamp"]),
		"big_deep_before_name": big_deep_row[0]["name"],
	}


def _collect_db_stats(frappe_mod) -> dict:
	version = frappe_mod.db.sql("SELECT VERSION()")[0][0]
	buf_pool = frappe_mod.db.sql("SHOW VARIABLES LIKE 'innodb_buffer_pool_size'")[0][1]
	counts = {
		dt_name: frappe_mod.db.count(dt_name)
		for dt_name in ("Channel Message", "Conversation", "Channel Handle", "Inbox", "Social Account")
	}
	tables = frappe_mod.db.sql(
		"""
		SELECT TABLE_NAME,
		       TABLE_ROWS,
		       ROUND(DATA_LENGTH / 1024 / 1024, 2) AS data_mb,
		       ROUND(INDEX_LENGTH / 1024 / 1024, 2) AS index_mb,
		       ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 2) AS total_mb
		FROM information_schema.TABLES
		WHERE TABLE_SCHEMA = DATABASE()
		  AND TABLE_NAME IN ('tabChannel Message', 'tabConversation', 'tabChannel Handle', 'tabInbox', 'tabSocial Account')
		ORDER BY (DATA_LENGTH + INDEX_LENGTH) DESC
		""",
		as_dict=True,
	)
	return {
		"version": version,
		"innodb_buffer_pool_size": int(buf_pool),
		"counts": counts,
		"tables": tables,
	}


def _format_report(site: str, runs: int, stats: dict, results: list[BenchmarkResult]) -> str:
	now_str = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
	buf_mb = stats["innodb_buffer_pool_size"] / (1024 * 1024)
	lines = [
		f"# Comments Load-Test Baseline ({site})",
		"",
		f"- **Generated:** {now_str}",
		f"- **Runs per case:** {runs}",
		f"- **MariaDB:** `{stats['version']}`",
		f"- **innodb_buffer_pool_size:** `{stats['innodb_buffer_pool_size']}` ({buf_mb:.1f} MiB)",
		"",
		"## Row Counts & Table Sizes",
		"",
		"| DocType | Row Count |",
		"|---|---:|",
	]
	for dt_name, cnt in stats["counts"].items():
		lines.append(f"| {dt_name} | {cnt:,} |")

	lines.extend(
		[
			"",
			"| Table | Approx Rows | Data (MiB) | Index (MiB) | Total (MiB) |",
			"|---|---:|---:|---:|---:|",
		]
	)
	for t in stats["tables"]:
		lines.append(
			f"| `{t['TABLE_NAME']}` | {int(t['TABLE_ROWS'] or 0):,} | {t['data_mb']} | {t['index_mb']} | {t['total_mb']} |"
		)

	lines.extend(
		[
			"",
			"## Endpoint Timings",
			"",
			"| Case | User | Median (ms) | p95 (ms) | Rows read | Rows | SQL Queries |",
			"|---|---|---:|---:|---:|---:|---:|",
		]
	)
	for r in results:
		lines.append(
			f"| {r.label} | `{r.user}` | {r.median_ms:.2f} | {r.p95_ms:.2f} | {int(round(r.median_rows_read)):,} | {r.result_count} | {len(r.captured_queries)} |"
		)

	extra_keys = sorted({k for r in results for k in r.median_handler_deltas} - set(HANDLER_READ_KEYS))
	handler_cols = list(HANDLER_READ_KEYS) + extra_keys
	if results and handler_cols:
		lines.extend(
			[
				"",
				"<details>",
				"<summary>Per-handler median counters (MariaDB SESSION STATUS deltas)</summary>",
				"",
				"| Case | User | " + " | ".join(handler_cols) + " |",
				"|---|---|" + "|".join(["---:"] * len(handler_cols)) + "|",
			]
		)
		for r in results:
			vals = [f"{int(round(r.median_handler_deltas.get(k, 0))):,}" for k in handler_cols]
			lines.append(f"| {r.label} | `{r.user}` | " + " | ".join(vals) + " |")
		lines.extend(["", "</details>"])

	lines.extend(["", "## Slow Query SQL & EXPLAIN", ""])
	for r in results:
		if not r.explains:
			continue
		lines.append(f"### {r.label} (`{r.user}`)")
		lines.append("")
		for idx, (q, plan) in enumerate(r.explains, start=1):
			lines.append(f"**Query {idx} ({q.duration_ms:.2f} ms):**")
			lines.append("```sql")
			lines.append(" ".join(q.sql.split()))
			lines.append("```")
			if isinstance(plan, str):
				lines.append(f"_{plan}_")
			elif plan:
				cols = ["id", "select_type", "table", "type", "possible_keys", "key", "rows", "Extra"]
				lines.append("| " + " | ".join(cols) + " |")
				lines.append("|" + "|".join(["---"] * len(cols)) + "|")
				for row in plan:
					vals = [str(row.get(c) if row.get(c) is not None else "") for c in cols]
					lines.append("| " + " | ".join(vals) + " |")
			lines.append("")

	return "\n".join(lines)


def run_measurements(args: argparse.Namespace) -> None:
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
		from msuite_inbox.inbox.api.v1 import conversation as conv_api
		from msuite_inbox.inbox.api.v1 import engage as engage_api
		from msuite_inbox.inbox.api.v1 import webhook as webhook_api

		targets = _discover_targets(frappe)
		stats = _collect_db_stats(frappe)
		results: list[BenchmarkResult] = []

		vis_inbox = targets["visible_inbox"]
		big_id = targets["big_post_id"]
		big_cnt = targets["big_post_cnt"]
		small_id = targets["small_post_id"]
		small_cnt = targets["small_post_cnt"]
		deep_dash = targets["deep_dashboard_start"]
		small_deep = max(1, small_cnt - min(10, max(1, small_cnt // 2)))
		big_deep = min(50000, max(1, big_cnt - min(50, max(1, big_cnt // 2))))

		# 1. get_comments_dashboard: with metrics (old screen, API default) and without (current screen)
		dashboard_cases = (
			("default", {}),
			("status=Pending", {"status": "Pending"}),
			("search", {"search": SEARCH_NEEDLE}),
			(f"deep start={deep_dash}", {"start": deep_dash}),
		)
		for user in ("Administrator", AGENT_EMAIL):
			for number, (include_metrics, suffix) in enumerate(((1, ""), (0, ", no metrics"))):
				for letter, (label, kwargs) in zip("abcd", dashboard_cases):
					results.append(
						_measure_case(
							frappe,
							f"1{letter}{'' if number == 0 else '2'}. get_comments_dashboard ({label}{suffix})",
							user,
							lambda kwargs=kwargs, include_metrics=include_metrics: engage_api.get_comments_dashboard(
								include_metrics=include_metrics, **kwargs
							),
							args.runs,
						)
					)

		# 2. list_posts_with_comments (legacy + Stage 2a paged)
		for user in ("Administrator", AGENT_EMAIL):
			results.append(
				_measure_case(
					frappe,
					"2. list_posts_with_comments (first page)",
					user,
					lambda: engage_api.list_posts_with_comments(limit=30, start=0),
					args.runs,
				)
			)
			frappe.set_user(user)
			if hasattr(frappe.local, "_inbox_vis_cache"):
				frappe.local._inbox_vis_cache = {}
			first_page = engage_api.list_posts_with_comments(paged=1, limit=30)
			post_cursor = first_page.get("next_cursor")
			if not post_cursor:
				raise RuntimeError(f"Expected next_cursor for list_posts_with_comments(paged=1) as {user}")
			frappe.set_user("Administrator")

			results.append(
				_measure_case(
					frappe,
					"2b. list_posts_with_comments (paged=1, first page)",
					user,
					lambda: engage_api.list_posts_with_comments(paged=1, limit=30),
					args.runs,
				)
			)
			results.append(
				_measure_case(
					frappe,
					"2c. list_posts_with_comments (paged=1, cursor page)",
					user,
					lambda c=post_cursor: engage_api.list_posts_with_comments(
						paged=1,
						limit=30,
						before_at=c["before_at"],
						before_post=c["before_post"],
					),
					args.runs,
				)
			)
			results.append(
				_measure_case(
					frappe,
					"2d. list_posts_with_comments (paged=1, tab=unread)",
					user,
					lambda: engage_api.list_posts_with_comments(paged=1, limit=30, tab="unread"),
					args.runs,
				)
			)

		# 3. list_comments_for_post (small + big, first + deep, legacy + Stage 2a paged)
		big_deep_at = targets["big_deep_before_at"]
		big_deep_name = targets["big_deep_before_name"]
		big_deep_off = targets["big_deep_offset"]
		for user in ("Administrator", AGENT_EMAIL):
			results.append(
				_measure_case(
					frappe,
					"3a. list_comments_for_post (small, first page)",
					user,
					lambda: engage_api.list_comments_for_post(post_id=small_id, inbox=vis_inbox, limit=100, start=0),
					args.runs,
				)
			)
			results.append(
				_measure_case(
					frappe,
					f"3b. list_comments_for_post (small, deep start={small_deep})",
					user,
					lambda: engage_api.list_comments_for_post(
						post_id=small_id, inbox=vis_inbox, limit=100, start=small_deep
					),
					args.runs,
				)
			)
			results.append(
				_measure_case(
					frappe,
					"3c. list_comments_for_post (big, first page)",
					user,
					lambda: engage_api.list_comments_for_post(post_id=big_id, inbox=vis_inbox, limit=100, start=0),
					args.runs,
				)
			)
			results.append(
				_measure_case(
					frappe,
					f"3d. list_comments_for_post (big, deep start={big_deep})",
					user,
					lambda: engage_api.list_comments_for_post(
						post_id=big_id, inbox=vis_inbox, limit=100, start=big_deep
					),
					args.runs,
				)
			)
			results.append(
				_measure_case(
					frappe,
					"3e. list_comments_for_post (paged=1, small, first page)",
					user,
					lambda: engage_api.list_comments_for_post(
						post_id=small_id, inbox=vis_inbox, paged=1, limit=100
					),
					args.runs,
				)
			)
			results.append(
				_measure_case(
					frappe,
					"3f. list_comments_for_post (paged=1, big, first page)",
					user,
					lambda: engage_api.list_comments_for_post(
						post_id=big_id, inbox=vis_inbox, paged=1, limit=100
					),
					args.runs,
				)
			)
			results.append(
				_measure_case(
					frappe,
					f"3g. list_comments_for_post (paged=1, big, deep cursor ~{big_deep_off})",
					user,
					lambda: engage_api.list_comments_for_post(
						post_id=big_id,
						inbox=vis_inbox,
						paged=1,
						limit=100,
						before_at=big_deep_at,
						before_name=big_deep_name,
					),
					args.runs,
				)
			)

		# 4. Loading replies of one comment (conversation.list_messages)
		reply_conv = targets["reply_conv"]
		for user in ("Administrator", AGENT_EMAIL):
			results.append(
				_measure_case(
					frappe,
					"4. list_messages (conversation replies)",
					user,
					lambda: conv_api.list_messages(conversation=reply_conv),
					args.runs,
				)
			)

		# 5. Ingest one new comment webhook event via receive_meta_feed
		orig_auth = webhook_api._require_provider_auth
		orig_req = getattr(frappe.local, "request", None)
		webhook_api._require_provider_auth = _noop

		def ingest_one_comment():
			comment_id = f"lt_wh_{uuid.uuid4().hex[:12]}"
			handle_id = f"lt_wh_user_{uuid.uuid4().hex[:8]}"
			payload = {
				"object": "page",
				"entry": [
					{
						"id": targets["fb_account_id"],
						"changes": [
							{
								"field": "feed",
								"value": {
									"item": "comment",
									"verb": "add",
									"comment_id": comment_id,
									"post_id": big_id,
									"parent_id": big_id,
									"message": f"Webhook benchmark comment {comment_id}",
									"created_time": int(time.time()),
									"from": {"id": handle_id, "name": f"LoadTest WH {handle_id}"},
								},
							}
						],
					}
				],
			}
			frappe.local.request = SimpleNamespace(
				method="POST",
				args={},
				headers={},
				get_json=lambda silent=True: payload,
			)
			res = webhook_api.receive_meta_feed()
			if not frappe.db.exists("Channel Message", {"platform_message_id": comment_id}):
				raise RuntimeError(
					f"receive_meta_feed did not create Channel Message for {comment_id}: {res!r}"
				)
			return res

		try:
			results.append(
				_measure_case(
					frappe,
					"5. receive_meta_feed (1 new FB comment)",
					"Administrator",
					ingest_one_comment,
					args.runs,
				)
			)
		finally:
			webhook_api._require_provider_auth = orig_auth
			frappe.local.request = orig_req

		report = _format_report(site, args.runs, stats, results)
		out_path = Path(args.out)
		out_path.parent.mkdir(parents=True, exist_ok=True)
		out_path.write_text(report, encoding="utf-8")
		print(f"Wrote baseline report to {out_path}")
	finally:
		frappe.destroy()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
	parser = argparse.ArgumentParser(description="Measure Comments endpoints and SQL EXPLAIN.")
	parser.add_argument("--site", default=ALLOWED_SITE, help="Target Frappe site (must be loadtest.localhost)")
	parser.add_argument("--bench-path", default=DEFAULT_BENCH_PATH, help="Path to frappe-bench")
	parser.add_argument("--runs", type=int, default=5, help="Number of timed runs per case (default: 5)")
	parser.add_argument("--out", default=DEFAULT_OUT, help="Output markdown report path")
	return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
	args = parse_args(argv)
	assert_allowed_site(args.site)
	run_measurements(args)
	return 0


if __name__ == "__main__":
	raise SystemExit(main())
