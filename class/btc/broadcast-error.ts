export class UnknownBroadcastOutcome extends Error {
  constructor() {
    super('SHA-256 submission status is unknown. Return to the wallet and check transaction history before trying again.');
  }
}
