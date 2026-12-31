def new_total(prices: list[int]) -> int:
    return sum(prices)


def legacy_total(prices: list[int]) -> int:
    return sum(prices) + 5 if prices else 0
