import React from 'react';
import { Alert } from 'react-native';
import { render, fireEvent, act } from '@testing-library/react-native';
import ChainReferenceSettings from '../../components/ChainReferenceSettings';
import { KILOMBINO, LAZARUS, saveExplorer, setHomeReference } from '../../blue_modules/chain-freshness';

jest.mock('../../blue_modules/chain-freshness', () => ({
  LAZARUS: 'https://mempool.lazarus-xbt.xyz',
  KILOMBINO: 'https://mempool.kilombino.com',
  getExplorer: async () => 'https://mempool.lazarus-xbt.xyz',
  getHomeReference: async () => ({ url: 'https://home.example/ref' }),
  saveExplorer: jest.fn(async value => value),
  setHomeReference: jest.fn(),
}));
jest.mock('../../components/themes', () => ({ useTheme: () => ({ colors: {} }) }));
jest.mock('../../components/Icon', () => () => null);

it('shows the default, switches presets, and saves edits independently of Knots', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const screen = render(<ChainReferenceSettings />);
  await act(async () => {});
  const field = () => screen.getByTestId('ChainExplorerURL');
  expect(field().props.value).toBe(LAZARUS);
  fireEvent.press(screen.getByTestId('UseKilombino'));
  expect(field().props.value).toBe(KILOMBINO);
  fireEvent.press(screen.getByTestId('UseLazarus'));
  expect(field().props.value).toBe(LAZARUS);
  fireEvent.changeText(field(), 'https://custom.example');
  await act(async () => {
    fireEvent.press(screen.getByTestId('SaveChainExplorer'));
  });
  expect(saveExplorer).toHaveBeenCalledWith('https://custom.example');
  expect(setHomeReference).not.toHaveBeenCalled();
  expect(screen.getByTestId('KnotsReferenceURL').props.value).toBe('https://home.example/ref');
  alert.mockRestore();
});
