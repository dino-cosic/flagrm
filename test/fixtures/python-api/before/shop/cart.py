from shop.features import Features
from shop.pricing import legacy_total, new_total


def checkout_total(features: Features, prices: list[int]) -> int:
    if features.new_checkout_enabled:
        return new_total(prices)
    return legacy_total(prices)


def theme(features: Features) -> str:
    return "dark" if features.dark_mode_enabled else "light"
