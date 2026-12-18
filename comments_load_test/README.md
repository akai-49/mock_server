# Comments Load Test Tooling

This folder contains load-test scripts for the Comments screen and comment webhook intake.

## Files

- `guard.py`: Allows only the throwaway site `loadtest.localhost`.
- `test_guard.py`: Unit tests for the site guard (no database needed).
- `generate.py`: Creates synthetic accounts, inboxes, users, conversations, and comments.
- `measure.py`: Times the Comments API endpoints and webhook intake, captures slow SQL, and writes an `EXPLAIN` report.

## Safety Rules

- The scripts accept `--site` and `--bench-path`. They stop with an error if `--site` is not `loadtest.localhost`.
- Both scripts patch `frappe.enqueue`, `frappe.enqueue_doc`, `frappe.publish_realtime`, and outbound HTTP calls (`requests` and `urllib.request.urlopen`) to no-ops. No background jobs run, and no external HTTP calls leave the process.
- All generated names, handles, emails, and tokens are synthetic (`LT-*` / `.invalid`).

## Run the Guard Tests

```bash
python3 -m unittest discover -s /Users/abhishek/Frappe/mock_server/comments_load_test -p "test_*.py"
```

## Generate Synthetic Data

Run all database scripts from the bench `sites` directory with the bench Python.

Small verification set (20 posts, 2,000 comments, 500 on one post):

```bash
cd /Users/abhishek/Frappe/lemnia_client/frappe-bench/sites
../env/bin/python /Users/abhishek/Frappe/mock_server/comments_load_test/generate.py \
  --site loadtest.localhost \
  --bench-path /Users/abhishek/Frappe/lemnia_client/frappe-bench \
  --posts 20 --comments 2000 --big-post 500 --reset
```

Full 1,000,000-comment set:

```bash
cd /Users/abhishek/Frappe/lemnia_client/frappe-bench/sites
../env/bin/python /Users/abhishek/Frappe/mock_server/comments_load_test/generate.py \
  --site loadtest.localhost \
  --bench-path /Users/abhishek/Frappe/lemnia_client/frappe-bench \
  --posts 1000 --comments 1000000 --big-post 200000 --reset
```

Use `--reset` to delete only records created by these scripts (`LT-*` and `lt_wh_*`) before generating new data.

## Run Measurements

```bash
cd /Users/abhishek/Frappe/lemnia_client/frappe-bench/sites
../env/bin/python /Users/abhishek/Frappe/mock_server/comments_load_test/measure.py \
  --site loadtest.localhost \
  --bench-path /Users/abhishek/Frappe/lemnia_client/frappe-bench \
  --runs 5 \
  --out /Users/abhishek/Frappe/docs/comments-load-test.md
```

`measure.py` fails loudly if any timed call returns an empty result or if `receive_meta_feed` does not create a `Channel Message` row.

For each timed run, `measure.py` snapshots MariaDB `SHOW SESSION STATUS` (`Handler_read*`, `Handler_tmp_write`, and `Handler_write`) on the `frappe.db` connection immediately before and after the call. The Endpoint Timings table reports the median **Rows read** (`Handler_read_first + Handler_read_key + Handler_read_next + Handler_read_prev + Handler_read_rnd + Handler_read_rnd_next`) alongside latency, with the per-handler breakdown in a collapsible section below the table.
