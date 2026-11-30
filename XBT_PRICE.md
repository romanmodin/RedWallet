# XBT price display

Settings → XBT price supports a manual quote or the latest NonKYC BTCB2/USDT trade. Existing automatic quotes refresh on foreground and pull-to-refresh. A failed refresh preserves the previous quote, currency, source and trade time. Manual quotes remain under user control.

The public [market endpoint](https://api.nonkyc.io/api/v2/market/getbysymbol/BTCB2_USDT) receives no wallet data. RedWallet verifies the market identity and market status, reads the decimal lastPrice, and uses lastTradeAt for freshness. Quotes 15 minutes old are marked stale. XBT Send uses a fresh USDT quote for amount entry and checks the frozen conversion again before review.
