import React from 'react';
import { StyleProp, StyleSheet, Text, TextStyle } from 'react-native';
import { formatBtcUsdcEstimate } from '../blue_modules/btc-usdc-price';
import { useSettings } from '../hooks/context/useSettings';
import { useXbtPriceClock } from '../hooks/useXbtPriceClock';

interface Props {
  satoshis: number;
  inline?: boolean;
  showSource?: boolean;
  style?: StyleProp<TextStyle>;
  testID?: string;
}
/** The same SHA-256 USDC quote is used for totals and cards, never the XBT quote. */
export default function BtcUsdcEstimate({ satoshis, inline = false, showSource = false, style, testID = 'BtcUsdcEstimate' }: Props) {
  const { btcUsdcPriceQuote: quote } = useSettings();
  const now = useXbtPriceClock(quote);
  if (!quote) return null;
  let estimate: string;
  try {
    estimate = formatBtcUsdcEstimate(satoshis, quote);
  } catch {
    return null;
  }
  const stale = now - quote.updatedAt >= 15 * 60 * 1000;
  const tradeTime = new Date(quote.updatedAt).toLocaleString();
  const ageLabel = stale ? ' · stale quote' : '';
  const text = `≈ ${estimate}${showSource ? '' : ageLabel}`;
  return (
    <Text
      testID={testID}
      style={style}
      numberOfLines={inline || showSource ? undefined : 1}
      adjustsFontSizeToFit={!inline && !showSource}
      minimumFontScale={0.75}
      accessibilityLabel={`SHA-256 approximate value ${estimate}. Coinbase last trade ${tradeTime}${stale ? '. Stale quote.' : ''}`}
    >
      {inline ? ` (${text})` : text}
      {showSource && <Text style={styles.source}>{`\nCoinbase market estimate · last trade ${tradeTime}${ageLabel}`}</Text>}
    </Text>
  );
}

const styles = StyleSheet.create({ source: { fontSize: 12, fontWeight: '400' } });
