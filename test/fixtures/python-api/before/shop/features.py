from shop.client import FlagClient
from shop.flags import Flags


class Features:
    def __init__(self, client: FlagClient) -> None:
        self.client = client

    @property
    def new_checkout_enabled(self) -> bool:
        """Whether orders go through the new checkout."""
        return self.client.is_enabled(Flags.NEW_CHECKOUT)

    @property
    def dark_mode_enabled(self) -> bool:
        return self.client.is_enabled(Flags.DARK_MODE)
