from shop.features import Features
from shop.pricing import new_total


def checkout_total(prices: list[int]) -> int:
    return new_total(prices)


def theme(features: Features) -> str:
    return "dark" if features.dark_mode_enabled else "light"
