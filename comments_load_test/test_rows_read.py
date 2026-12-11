"""Unit tests for MariaDB handler status snapshot diffing and rows-read summation."""

from __future__ import annotations

import unittest

from measure import HANDLER_READ_KEYS, diff_handler_status, sum_rows_read


class TestRowsRead(unittest.TestCase):
	"""Verify pure snapshot subtraction and Handler_read_* summation."""

	def test_diff_and_sum_rows_read(self) -> None:
		before = {
			"Handler_read_first": 10,
			"Handler_read_key": 20,
			"Handler_read_next": 100,
			"Handler_read_prev": 5,
			"Handler_read_rnd": 2,
			"Handler_read_rnd_next": 500,
			"Handler_tmp_write": 30,
			"Handler_write": 4,
		}
		after = {
			"Handler_read_first": 12,
			"Handler_read_key": 35,
			"Handler_read_next": 400,
			"Handler_read_prev": 5,
			"Handler_read_rnd": 7,
			"Handler_read_rnd_next": 1500,
			"Handler_tmp_write": 80,
			"Handler_write": 9,
		}

		delta = diff_handler_status(before, after)
		self.assertEqual(
			delta,
			{
				"Handler_read_first": 2,
				"Handler_read_key": 15,
				"Handler_read_next": 300,
				"Handler_read_prev": 0,
				"Handler_read_rnd": 5,
				"Handler_read_rnd_next": 1000,
				"Handler_tmp_write": 50,
				"Handler_write": 5,
			},
		)
		self.assertEqual(sum_rows_read(delta), 2 + 15 + 300 + 0 + 5 + 1000)

	def test_missing_keys_and_negative_clamped_to_zero(self) -> None:
		before = {"Handler_read_key": 50}
		after = {"Handler_read_key": 40, "Handler_read_next": 7, "Handler_read_last": 1}

		delta = diff_handler_status(before, after)
		self.assertEqual(delta["Handler_read_key"], 0)
		self.assertEqual(delta["Handler_read_next"], 7)
		self.assertEqual(delta["Handler_read_last"], 1)
		self.assertEqual(sum_rows_read(delta), 7)
		self.assertEqual(len(HANDLER_READ_KEYS), 6)


if __name__ == "__main__":
	unittest.main()
