// Safe, stable diagnostics: never attach a URL, txid, raw transaction or provider response.
export type SeparationReason =
  | 'TRANSPORT'
  | 'DEADLINE'
  | 'DISAGREEMENT'
  | 'INVALID_PROOF'
  | 'NEGATIVE_PROOF'
  | 'STALE'
  | 'NO_ANCESTRY'
  | 'EVIDENCE_UNAVAILABLE';

// Fixed diagnostic labels only; never include provider text or wallet data.
export type SeparationStage = 'NATIVE_INACTIVE' | 'NATIVE_REQUEST' | 'EXPLORER_RESPONSE' | 'EVIDENCE_CHECK' | 'PROOF_CHECK';

const messages: Record<SeparationReason, string> = {
  TRANSPORT: 'an explorer connection is temporarily unavailable',
  DEADLINE: 'the evidence request was canceled or the search exceeded its time limit',
  DISAGREEMENT: 'the two SHA-256 chain sources disagree',
  INVALID_PROOF: 'coin separation evidence is invalid',
  NEGATIVE_PROOF: 'the SHA-256 chain does not establish exclusive funding',
  STALE: 'SHA-256 chain tip freshness could not be established',
  NO_ANCESTRY: 'no eligible mining ancestry was found',
  EVIDENCE_UNAVAILABLE: 'the required funding ancestry or evidence is unavailable',
};

export class SeparationEvidenceError extends Error {
  constructor(
    readonly reason: SeparationReason,
    readonly stage?: SeparationStage,
  ) {
    super(
      `Coin separation could not be verified [${reason}]: ${
        reason === 'INVALID_PROOF' && stage === 'NATIVE_INACTIVE'
          ? 'the app was not active when the evidence request was started; no proof was evaluated for this request'
          : reason === 'INVALID_PROOF' && stage === 'NATIVE_REQUEST'
            ? 'the device refused the local evidence request; no proof was evaluated for this request'
            : messages[reason]
      }. Standard signing is blocked.${stage ? ' Stage: ' + stage + '.' : ''}`,
    );
    this.name = 'SeparationEvidenceError';
  }
}

export function isRetryableSeparationError(error: unknown): boolean {
  return error instanceof SeparationEvidenceError && ['TRANSPORT', 'DEADLINE', 'DISAGREEMENT'].includes(error.reason);
}
