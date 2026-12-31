from shop.client import FlagClient

client = FlagClient()
if client.is_enabled("new-checkout"):
    print("backfilling new checkout orders")
