import { AppState, type AppStateStatus } from 'react-native';
import { authorizeInForeground, watchForegroundReview } from '../../blue_modules/foreground-authorization';

jest.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: jest.fn() },
  Platform: { OS: 'ios' },
}));

const listeners = new Set<(state: AppStateStatus) => void>();
const change = (state: AppStateStatus) => {
  Object.defineProperty(AppState, 'currentState', { value: state, configurable: true });
  for (const listener of listeners) listener(state);
};

let focused = true;
let blur: (() => void) | undefined;
const start = () =>
  watchForegroundReview(
    () => focused,
    invalidate => {
      blur = invalidate;
      return () => {
        blur = undefined;
      };
    },
  );

beforeEach(() => {
  jest.useFakeTimers();
  focused = true;
  listeners.clear();
  blur = undefined;
  change('active');
  jest.mocked(AppState.addEventListener).mockImplementation((_event, listener) => {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
});

test('waits for active after iOS authentication before allowing a current review', async () => {
  const review = start();
  const ready = authorizeInForeground(async () => {
    change('inactive');
    return true;
  }, review.isCurrent);
  await Promise.resolve();
  expect(review.isReady()).toBe(false);
  change('active');
  expect(await ready).toBe(true);
  expect(review.isReady()).toBe(true);
  review.dispose();
  expect(review.isReady()).toBe(false);
  expect(listeners.size).toBe(0);
  expect(blur).toBeUndefined();
});

test('background during authentication cannot revive a review on return', async () => {
  const review = start();
  const ready = authorizeInForeground(async () => {
    change('inactive');
    return true;
  }, review.isCurrent);
  await Promise.resolve();
  change('background');
  change('active');
  expect(await ready).toBe(false);
  expect(review.isReady()).toBe(false);
  review.dispose();
});

test('temporary inactivity without an active event times out closed', async () => {
  const review = start();
  const ready = authorizeInForeground(async () => {
    change('inactive');
    return true;
  }, review.isCurrent);
  await Promise.resolve();
  jest.advanceTimersByTime(3000);
  expect(await ready).toBe(false);
  expect(review.isReady()).toBe(false);
  review.dispose();
});

test('background after authentication invalidates the pending review', async () => {
  const review = start();
  expect(await authorizeInForeground(async () => true, review.isCurrent)).toBe(true);
  change('background');
  change('active');
  expect(review.isReady()).toBe(false);
  review.dispose();
});

test('navigation blur revokes the review even after focus returns', () => {
  const review = start();
  focused = false;
  blur?.();
  focused = true;
  expect(review.isReady()).toBe(false);
  review.dispose();
});

test('entry while inactive is not revived on return to active', () => {
  change('inactive');
  const review = start();
  change('active');
  expect(review.isReady()).toBe(false);
  review.dispose();
});

test('denied authentication does not authorize a submission', async () => {
  const review = start();
  expect(await authorizeInForeground(async () => false, review.isCurrent)).toBe(false);
  review.dispose();
  expect(review.isReady()).toBe(false);
});
