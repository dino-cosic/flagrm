import pytest

from shop.cart import checkout_total, theme
from shop.client import FlagClient
from shop.features import Features
from shop.flags import Flags


def test_total_with_new_checkout() -> None:
    assert checkout_total([100, 50]) == 150


@pytest.mark.parametrize("enabled", [True])
def test_total_of_an_empty_cart(enabled: bool) -> None:
    assert checkout_total([]) == 0


def test_dark_theme() -> None:
    assert theme(Features(FlagClient({Flags.DARK_MODE: True}))) == "dark"
