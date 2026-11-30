import { XbtHeaderWork } from '../../class/xbt/header-work';

// Published historical header 961641 (bitcoin-desktop/schema d4980632).
const successor =
  '000000a0eb8ef1961354c8a8e794a4e5464fe13b2959f47296f6e5c150000000000000006639b797171dbe9c48f7d32714d7a3c7d850bfee30772864e4214ed9d80282fea5ce936a4f8d001a7c31a7570cb5e64aa5ce936a00000000b1ccf00d020000000000000000000000120200000000000000000000000000000000000069ac0e000000000000000000000000000000000000000000000000000000000000000000';
export function checkCheckpointWork(): boolean {
  const successorTime = 1788071589;
  const chain = new XbtHeaderWork(successorTime - 7200);
  const header = Buffer.from(successor, 'hex');
  // Knots rejects these wire encodings before checking work. Exercise the same path on Hermes.
  const invalidEncodings = [
    { version: 4, flags: 0, reason: 'Invalid XBT header version' },
    { version: 0x80000003, flags: 0, reason: 'Invalid XBT header version' },
    { version: 0xa0000000, flags: 0x40, reason: 'Reserved XBT header flags' },
    { version: 0xa0000000, flags: 0x80, reason: 'Reserved XBT header flags' },
  ];
  for (const { version, flags, reason } of invalidEncodings) {
    const invalid = Buffer.from(header);
    invalid.writeUInt32LE(version, 0);
    invalid[110] = flags;
    try {
      chain.append([invalid]);
      return false;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== reason) throw error;
    }
  }
  try {
    new XbtHeaderWork(successorTime - 7201).append([header]);
    return false;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('future')) throw error;
  }
  const altered = Buffer.from(header);
  altered[76] += 1;
  try {
    chain.append([altered]);
    return false;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('Insufficient XBT header work')) throw error;
  }
  try {
    chain.append([header, header]);
    return false;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('height')) throw error;
  }
  const tip = chain.append([header]);
  return (
    tip.height === 961641 && tip.hash === '0000000000000010ef13157db08c138ea82aa1ac0ec360bdb9f101ce3ed7f7b6' && tip.workSinceCheckpoint > 0n
  );
}
