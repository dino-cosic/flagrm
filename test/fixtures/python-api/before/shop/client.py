class FlagClient:
    def __init__(self, values: dict[str, bool] | None = None) -> None:
        self.values = values or {}

    def is_enabled(self, flag: str) -> bool:
        return self.values.get(flag, False)
