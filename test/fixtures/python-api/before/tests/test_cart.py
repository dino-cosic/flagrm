import pytest

from shop.cart import checkout_total, theme
from shop.client import FlagClient
from shop.features import Features
from shop.flags import Flags


def features(enabled: bool) -> Features:
    return Features(FlagClient({Flags.NEW_CHECKOUT: enabled}))


def test_total_with_new_checkout() -> None:
    assert checkout_total(features(True), [100, 50]) == 150


def test_total_with_old_checkout() -> None:
    assert checkout_total(features(False), [100, 50]) == 155


@pytest.mark.parametrize("enabled", [True, False])
def test_total_of_an_empty_cart(enabled: bool) -> None:
    assert checkout_total(features(enabled), []) == 0


def test_dark_theme() -> None:
    assert theme(Features(FlagClient({Flags.DARK_MODE: True}))) == "dark"
