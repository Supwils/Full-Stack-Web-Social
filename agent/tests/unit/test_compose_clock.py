"""`compose.now()` honours `SWIL_CLOCK_SKEW_SECONDS` (backfill rounds)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from swil_agent.cli import compose


def test_unset_skew_is_the_wall_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SWIL_CLOCK_SKEW_SECONDS", raising=False)
    assert compose.clock_skew() == timedelta(0)
    assert abs(compose.now(UTC) - datetime.now(UTC)) < timedelta(seconds=5)


def test_a_negative_skew_moves_the_clock_back(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SWIL_CLOCK_SKEW_SECONDS", str(-13 * 86400))
    shifted = compose.now(UTC)
    expected = datetime.now(UTC) - timedelta(days=13)
    assert abs(shifted - expected) < timedelta(seconds=5)


@pytest.mark.parametrize("raw", ["", "  ", "-5d", "1.5"])
def test_a_blank_or_non_integer_skew_is_zero(monkeypatch: pytest.MonkeyPatch, raw: str) -> None:
    monkeypatch.setenv("SWIL_CLOCK_SKEW_SECONDS", raw)
    assert compose.clock_skew() == timedelta(0)
