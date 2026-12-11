"""Unit tests for the throwaway-site safety guard (no database required)."""

from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path

from guard import ALLOWED_SITE, UnsafeSiteError, assert_allowed_site

HERE = Path(__file__).resolve().parent


class TestSiteGuard(unittest.TestCase):
	"""Verify that only the allowed throwaway site is accepted."""

	def test_allowed_site_constant(self) -> None:
		self.assertEqual(ALLOWED_SITE, "loadtest.localhost")

	def test_accepts_allowed_site(self) -> None:
		self.assertEqual(assert_allowed_site("loadtest.localhost"), "loadtest.localhost")

	def test_refuses_other_sites(self) -> None:
		forbidden = [
			"lemnia.localhost",
			"site1.local",
			"production.example.com",
			"loadtest.localhost.evil",
			"LOADTEST.LOCALHOST",
			"",
			"   ",
			None,
		]
		for site in forbidden:
			with self.subTest(site=site):
				with self.assertRaises(UnsafeSiteError):
					assert_allowed_site(site)

	def test_generate_cli_refuses_other_site(self) -> None:
		proc = subprocess.run(
			[
				sys.executable,
				str(HERE / "generate.py"),
				"--site",
				"lemnia.localhost",
				"--bench-path",
				"/nonexistent",
			],
			capture_output=True,
			text=True,
		)
		self.assertNotEqual(proc.returncode, 0)
		self.assertIn("Refusing to run on site", proc.stderr + proc.stdout)

	def test_measure_cli_refuses_other_site(self) -> None:
		proc = subprocess.run(
			[
				sys.executable,
				str(HERE / "measure.py"),
				"--site",
				"lemnia.localhost",
				"--bench-path",
				"/nonexistent",
			],
			capture_output=True,
			text=True,
		)
		self.assertNotEqual(proc.returncode, 0)
		self.assertIn("Refusing to run on site", proc.stderr + proc.stdout)


if __name__ == "__main__":
	unittest.main()
