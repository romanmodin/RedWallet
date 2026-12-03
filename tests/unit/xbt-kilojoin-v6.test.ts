// Official vectors from Kilombino/kilojoin fa070bd0a601405ecde59a7045f9e17398d72926, docs/vectors.json.
import vectors from './fixtures/kilojoin-v6-vectors.json';
import legacy from './fixtures/kilojoin-vectors.json';
import { signEvent } from '../../class/xbt/kilojoin/crypto';
import { parsePool, termsHash, memberMac } from '../../class/xbt/kilojoin/protocol';

const base = vectors.announcement;
const now = base.timeout - 100;
function signed(patch: Record<string, unknown> = {}) {
  return signEvent(
    {
      kind: 32022,
      created_at: now,
      tags: [
        ['d', base.id],
        ['t', 'kilojoin'],
      ],
      content: JSON.stringify({ ...base, ...patch }),
    },
    Buffer.from(legacy.pool.pool_secret, 'hex'),
    Buffer.alloc(32, 8),
  );
}
function checked(patch: Record<string, unknown> = {}) {
  const terms = parsePool(signed(patch), now, true, true, true);
  if (terms.v !== 6) throw new Error('Expected v6');
  return terms;
}

test('matches the upstream v6 terms hash and message authentication vectors', () => {
  expect(termsHash(checked())).toBe(vectors.terms_hash);
  expect(memberMac(legacy.join.token, 'sync', vectors.mac_sync.at)).toBe(vectors.mac_sync.mac);
  expect(memberMac(legacy.join.token, 'vote', vectors.mac_vote_unchanged.vote_id, true)).toBe(vectors.mac_vote_unchanged.mac);
  expect(termsHash(checked({ peers: 2 }))).toBe(vectors.terms_hash);
  expect(termsHash(checked({ private: true }))).not.toBe(vectors.terms_hash);
  expect(termsHash(checked({ payments: [4000, 6000] }))).not.toBe(vectors.terms_hash);
  expect(() => parsePool(signed(), now)).toThrow('Unsupported');
});
test.each([
  ['vote', 599],
  ['vote', 3601],
  ['outputs', 299],
  ['outputs', 1801],
  ['sign', 1199],
  ['sign', 7201],
  ['final', base.timeout],
  ['final', base.timeout + 86401],
  ['vote', '600'],
  ['sign', 1200.5],
])('checks v6 %s window %s', (field, value) => {
  expect(() => checked({ async: { ...base.async, [field]: value } })).toThrow();
});
test('requires explicit valid payment terms for both plain mixes and payment pools', () => {
  expect(checked().payments).toEqual([]);
  for (const payments of [null, undefined, 'none', [300, 9700], [4000, 5999]]) expect(() => checked({ payments })).toThrow();
  expect(() => checked({ blind_key: base.blind_key.replace(':010001', ':010003') })).toThrow();
});
