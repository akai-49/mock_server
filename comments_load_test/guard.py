"""Site safety guard for comments load-test scripts.

Ensures load-test tools never connect to or mutate any site other than
the designated throwaway site.
"""

from __future__ import annotations

ALLOWED_SITE = "loadtest.localhost"


class UnsafeSiteError(ValueError):
	"""Raised when a script is invoked against a non-throwaway site."""


def assert_allowed_site(site: str | None) -> str:
	"""Validate that ``site`` is strictly the allowed throwaway site.

	Args:
		site: Site name passed via CLI or caller.

	Returns:
		The validated site name.

	Raises:
		UnsafeSiteError: If ``site`` is missing, blank, or not ``ALLOWED_SITE``.
	"""
	cleaned = (site or "").strip()
	if cleaned != ALLOWED_SITE:
		raise UnsafeSiteError(
			f"Refusing to run on site {site!r}. Only {ALLOWED_SITE!r} is allowed."
		)
	return cleaned
