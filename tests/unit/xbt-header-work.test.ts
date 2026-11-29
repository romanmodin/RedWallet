import { retargetXbtWork } from '../../class/xbt/header-work';
import { checkCheckpointWork } from '../helpers/checkpoint-work';

test('verifies the archived successor and discards an invalid batch', () => {
  expect(checkCheckpointWork()).toBe(true);
});

test.each([
  [1262152739 - 1261130161, 0x1d00ffff, 0x1d00d86a],
  [1233061996 - 1231006505, 0x1d00ffff, 0x1d00ffff],
  [1279297671 - 1279008237, 0x1c05a3f4, 0x1c0168fd],
  [1269211443 - 1263163443, 0x1c387f6f, 0x1d00e1fd],
])('matches Knots retarget for elapsed %i and bits %i', (elapsed, bits, wanted) => {
  expect(retargetXbtWork(bits, elapsed)).toBe(wanted);
});
