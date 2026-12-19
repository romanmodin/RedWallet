export class UnknownBroadcastOutcome extends Error {
  constructor(chain: 'SHA-256' | 'XBT' = 'SHA-256') {
    super(`${chain} submission status is unknown. Return to the wallet and check transaction history before trying again.`);
  }
}
