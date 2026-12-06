# Payment life cycle

wallet-api owns the life cycle of a passkey wallet payment: it stores every prepared, signed and submitted payment
with its status, and that status is the single source of truth for whether a payment of a wallet is unresolved. The
client shows what this service returns and keeps no payment state of its own.
