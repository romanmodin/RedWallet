import { getXbtAccountMembers, xbtGroupedCards } from '../../blue_modules/xbt-account-groups';
import { selectWalletNetwork, isBtcWallet } from '../../blue_modules/wallet-network';
import React, { useCallback, useContext, useEffect, useReducer, useRef, useMemo } from 'react';
import ArtworkSkinSurface from '../../components/ArtworkSkinSurface';
import { useArtworkSkinSelection } from '../../blue_modules/artwork-skin';
import { useFocusEffect, useIsFocused, useRoute, RouteProp } from '@react-navigation/native';
import { Alert, findNodeHandle, Image, InteractionManager, StyleSheet, Text, useWindowDimensions, View, ScrollView } from 'react-native';
import { getClipboardContent } from '../../blue_modules/clipboard';
import { isDesktop } from '../../blue_modules/environment';
import * as fs from '../../blue_modules/fs';
import triggerHapticFeedback, { HapticFeedbackTypes } from '../../blue_modules/hapticFeedback';
import DeeplinkSchemaMatch from '../../class/deeplink-schema-match';
import { ExtendedTransaction, TWallet } from '../../class/wallets/types';
import presentAlert from '../../components/Alert';
import { FButton, FContainer, FloatButtonsBottomFade, getFloatingButtonReservedHeight } from '../../components/FloatButtons';
import { useTheme } from '../../components/themes';
import { TransactionListItem } from '../../components/TransactionListItem';
import WalletsCarousel, { getWalletCarouselItemWidth, CarouselListRefType } from '../../components/WalletsCarousel';
import { useSizeClass, SizeClass } from '../../blue_modules/sizeClass';
import loc from '../../loc';
import ActionSheet from '../ActionSheet';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { ConnectionPollContext } from '../../navigation/ConnectionPollContext';
import { DetailViewStackParamList } from '../../navigation/DetailViewStackParamList';
import { useExtendedNavigation } from '../../hooks/useExtendedNavigation';
import { useStorage } from '../../hooks/context/useStorage';
import TotalWalletsBalance from '../../components/TotalWalletsBalance';
import { useSettings } from '../../hooks/context/useSettings';
import useMenuElements from '../../hooks/useMenuElements';
import SafeAreaSectionList from '../../components/SafeAreaSectionList';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scanQrHelper } from '../../helpers/scan-qr';

const WalletsListSections = { CAROUSEL: 'CAROUSEL', TRANSACTIONS: 'TRANSACTIONS' };
const SECTION_HEADER_BASE_HEIGHT = 56;

/** Electrum `ping` while the list is visible; detects mid-session drops without polling when user is elsewhere. */
const ELECTRUM_HEALTH_POLL_WHILE_WALLETS_LIST_FOCUSED_MS = 30_000;

type SectionData = {
  key: string;
  data: ExtendedTransaction[];
};

enum ActionTypes {
  SET_LOADING,
  SET_WALLETS,
  SET_CURRENT_INDEX,
  SET_REFRESH_FUNCTION,
}

interface SetLoadingAction {
  type: ActionTypes.SET_LOADING;
  payload: boolean;
}

interface SetWalletsAction {
  type: ActionTypes.SET_WALLETS;
  payload: TWallet[];
}

interface SetCurrentIndexAction {
  type: ActionTypes.SET_CURRENT_INDEX;
  payload: number;
}

interface SetRefreshFunctionAction {
  type: ActionTypes.SET_REFRESH_FUNCTION;
  payload: () => void;
}

type WalletListAction = SetLoadingAction | SetWalletsAction | SetCurrentIndexAction | SetRefreshFunctionAction;

interface WalletListState {
  isLoading: boolean;
  wallets: TWallet[];
  currentWalletIndex: number;
  refreshFunction: () => void;
}

const initialState = {
  isLoading: false,
  wallets: [],
  currentWalletIndex: 0,
  refreshFunction: () => {},
};

function reducer(state: WalletListState, action: WalletListAction) {
  switch (action.type) {
    case ActionTypes.SET_LOADING:
      return { ...state, isLoading: action.payload };
    case ActionTypes.SET_WALLETS:
      return { ...state, wallets: action.payload };
    case ActionTypes.SET_CURRENT_INDEX:
      return { ...state, currentWalletIndex: action.payload };
    case ActionTypes.SET_REFRESH_FUNCTION:
      return { ...state, refreshFunction: action.payload };
    default:
      return state;
  }
}

type NavigationProps = NativeStackNavigationProp<DetailViewStackParamList, 'WalletsList'>;
type RouteProps = RouteProp<DetailViewStackParamList, 'WalletsList'>;

const WalletsList: React.FC = () => {
  const [state, dispatch] = useReducer(reducer, initialState);
  const { isLoading } = state;
  const { sizeClass, isLarge } = useSizeClass();
  const walletsCarousel = useRef<CarouselListRefType>(null);
  const connectionPoll = useContext(ConnectionPollContext);
  const currentWalletIndex = useRef<number>(0);
  const { registerTransactionsHandler, unregisterTransactionsHandler } = useMenuElements();
  const { wallets, getTransactions, refreshAllWalletTransactions } = useStorage();
  const { isTotalBalanceEnabled, isElectrumDisabled, xbtPriceQuote, refreshNonkycXbtPriceQuote, refreshCoinbaseBtcPriceQuote } =
    useSettings();
  const { width, fontScale } = useWindowDimensions();
  const selectedSkin = useArtworkSkinSelection();
  const artworkSkin = selectedSkin !== 'off';
  const insets = useSafeAreaInsets();
  const sectionHeaderHeight = Math.round(SECTION_HEADER_BASE_HEIGHT * fontScale);
  const floatingButtonHeight = getFloatingButtonReservedHeight(fontScale, insets.bottom);
  const { colors, scanImage } = useTheme();
  const navigation = useExtendedNavigation<NavigationProps>();
  const isFocused = useIsFocused();
  const route = useRoute<RouteProps>();
  const dataSource = getTransactions(undefined, 10);
  const grouped = useMemo(() => xbtGroupedCards(wallets), [wallets]);
  useFocusEffect(
    useCallback(() => {
      selectWalletNetwork(wallets[currentWalletIndex.current]);
    }, [wallets]),
  );
  const walletsCount = useRef<number>(wallets.length);
  const walletActionButtonsRef = useRef<View>(null);

  const stylesHook = StyleSheet.create({
    safeHorizontal: { paddingLeft: insets.left, paddingRight: insets.right },
    walletsListWrapper: {
      backgroundColor: artworkSkin ? 'transparent' : colors.brandingColor,
    },
    listHeaderBack: {
      backgroundColor: artworkSkin ? 'transparent' : colors.background,
      paddingTop: sizeClass === SizeClass.Large ? 8 : 0,
      minHeight: sectionHeaderHeight,
    },
    listHeaderText: {
      color: colors.foregroundColor,
      marginVertical: Math.round(16 * fontScale),
    },
  });

  const refreshWallets = useCallback(
    async (index: number | undefined, showLoadingIndicator = true, showUpdateStatusIndicator = false) => {
      if (isElectrumDisabled && !isBtcWallet(wallets[index ?? currentWalletIndex.current])) return;
      dispatch({ type: ActionTypes.SET_LOADING, payload: showLoadingIndicator });
      try {
        await refreshAllWalletTransactions(
          isBtcWallet(wallets[index ?? currentWalletIndex.current]) ? (index ?? currentWalletIndex.current) : index,
          showUpdateStatusIndicator,
        );
      } catch (error) {
        console.error(error);
      } finally {
        dispatch({ type: ActionTypes.SET_LOADING, payload: false });
        // After a native Electrum error alert, the first `refreshing={false}` can fail to repaint until the
        // alert is dismissed; run again once interactions finish so pull-to-refresh does not appear stuck.
        InteractionManager.runAfterInteractions(() => {
          dispatch({ type: ActionTypes.SET_LOADING, payload: false });
        });
      }
    },
    [isElectrumDisabled, refreshAllWalletTransactions, wallets],
  );

  const refreshTransactions = useCallback(() => {
    // Manual pull-to-refresh already has its own loading UI, so we
    // don't surface the global "Updating..." header pill here.
    return refreshWallets(undefined, true, false);
  }, [refreshWallets]);

  useEffect(() => {
    // Initial load of transactions without triggering scroll
    const initialLoad = async () => {
      if (isElectrumDisabled && !isBtcWallet(wallets[currentWalletIndex.current])) return;
      try {
        await refreshAllWalletTransactions(isBtcWallet(wallets[currentWalletIndex.current]) ? currentWalletIndex.current : undefined, true);
      } catch (error) {
        console.error(error);
      }
    };

    initialLoad();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onRefresh = useCallback(() => {
    console.debug('WalletsList onRefresh');
    if (wallets.some(isBtcWallet)) refreshCoinbaseBtcPriceQuote().catch(() => {});
    if (xbtPriceQuote?.source === 'neoxex' || xbtPriceQuote?.source === 'nonkyc') refreshNonkycXbtPriceQuote().catch(() => {});
    return refreshTransactions();
    // Optimized for Mac option doesn't like RN Refresh component. Menu Elements now handles it for macOS
  }, [refreshTransactions, wallets, xbtPriceQuote?.source, refreshNonkycXbtPriceQuote, refreshCoinbaseBtcPriceQuote]);

  useEffect(() => {
    const screenKey = route.name;
    console.log(`[WalletsList] Registering handler with key: ${screenKey}`);
    registerTransactionsHandler(onRefresh, screenKey);

    return () => {
      console.log(`[WalletsList] Unmounting - cleaning up handler for: ${screenKey}`);
      unregisterTransactionsHandler(screenKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRefresh, registerTransactionsHandler, unregisterTransactionsHandler]);

  useFocusEffect(
    useCallback(() => {
      connectionPoll?.pollConnection();
      const screenKey = route.name;

      return () => {
        console.log(`[WalletsList] Blurred - cleaning up handler for: ${screenKey}`);
        unregisterTransactionsHandler(screenKey);
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [connectionPoll, unregisterTransactionsHandler]),
  );

  useEffect(() => {
    if (!isFocused || isElectrumDisabled || !connectionPoll) return;
    const interval = setInterval(() => {
      connectionPoll.pollConnection();
    }, ELECTRUM_HEALTH_POLL_WHILE_WALLETS_LIST_FOCUSED_MS);
    return () => clearInterval(interval);
  }, [isFocused, isElectrumDisabled, connectionPoll]);

  useEffect(() => {
    // new wallet added - no longer auto-scrolls
    if (!isLarge) {
      // Just update the count, no scrolling
      walletsCount.current = wallets.length;
    }
  }, [isLarge, wallets]);

  const onBarScanned = useCallback(
    (value: any) => {
      if (!value) return;
      try {
        DeeplinkSchemaMatch.navigationRouteFor({ url: value }, completionValue => {
          triggerHapticFeedback(HapticFeedbackTypes.NotificationSuccess);
          // @ts-ignore: for now
          navigation.navigate(...completionValue);
        });
      } catch (e: any) {
        Alert.alert(loc.send.details_scan_error, e.message);
      }
    },
    [navigation],
  );

  const handleClick = useCallback(
    (item?: TWallet) => {
      if (item?.getID) {
        selectWalletNetwork(item);
        const walletID = item.getID();
        if (getXbtAccountMembers(item, wallets).length > 1) {
          navigation.navigate('XbtAccountGroup', { walletID });
          return;
        }
        navigation.navigate('WalletTransactions', {
          walletID,
          walletType: item.type,
        });
      } else {
        navigation.navigate('AddWalletRoot');
      }
    },
    [navigation, wallets],
  );

  const onSnapToItem = useCallback(
    (e: { nativeEvent: { contentOffset: any } }) => {
      if (!isFocused) return;

      const contentOffset = e.nativeEvent.contentOffset;
      const cardWidth = getWalletCarouselItemWidth(width);
      const snapStep = cardWidth; // keep in sync with WalletsCarousel snap interval
      const cardIndex = Math.max(0, Math.round(contentOffset.x / snapStep));
      const card = grouped.wallets[cardIndex];
      const index = card ? wallets.findIndex(w => w.getID() === card.getID()) : wallets.length;

      selectWalletNetwork(wallets[index]);
      if (currentWalletIndex.current !== index) {
        console.debug('onSnapToItem', wallets.length === index ? 'NewWallet/Importing card' : index);
        triggerHapticFeedback(HapticFeedbackTypes.Selection);
        if (wallets[index] && (wallets[index].timeToRefreshBalance() || wallets[index].timeToRefreshTransaction())) {
          refreshWallets(index, false, false);
        }
        currentWalletIndex.current = index;
      }
    },
    [isFocused, refreshWallets, wallets, grouped, width],
  );

  const renderListHeaderComponent = useCallback(() => {
    return (
      <View style={[styles.listHeaderBack, stylesHook.listHeaderBack]}>
        <Text
          textBreakStrategy="simple"
          style={[styles.listHeaderText, stylesHook.listHeaderText, styles.transactionsTitle]}
          numberOfLines={2}
          adjustsFontSizeToFit={true}
        >
          {`${loc.transactions.list_title}${'  '}`}
        </Text>
      </View>
    );
  }, [stylesHook.listHeaderBack, stylesHook.listHeaderText]);

  const handleLongPress = useCallback(() => {
    navigation.navigate('ManageWallets');
  }, [navigation]);

  const renderTransactionListsRow = useCallback(
    (item: ExtendedTransaction) => (
      // Ark wallet rows have no on-chain `hash` — fall back to their
      // synthetic `txid` so each row gets a unique React key.
      <TransactionListItem
        key={item.hash ?? (item as { txid?: string }).txid}
        item={item}
        itemPriceUnit={item.walletPreferredBalanceUnit}
        walletID={item.walletID}
      />
    ),
    [],
  );

  const renderWalletsCarousel = useCallback(() => {
    return (
      <>
        <WalletsCarousel
          data={grouped.wallets}
          groupCards={grouped.cards}
          extraData={[wallets, grouped]}
          onPress={handleClick}
          handleLongPress={handleLongPress}
          onMomentumScrollEnd={onSnapToItem}
          ref={walletsCarousel}
          onNewWalletPress={handleClick}
          testID="WalletsList"
          horizontal
          scrollEnabled={isFocused}
          animateChanges={true}
        />
      </>
    );
  }, [handleClick, handleLongPress, isFocused, onSnapToItem, wallets, grouped]);

  const renderSectionItem = useCallback(
    ({ item }: { item: ExtendedTransaction }) => renderTransactionListsRow(item),
    [renderTransactionListsRow],
  );

  const renderSectionHeader = useCallback(
    (section: { section: { key: any } }) => {
      if (sizeClass === SizeClass.Large) {
        return null;
      }

      switch (section.section.key) {
        case WalletsListSections.TRANSACTIONS:
          return renderListHeaderComponent();
        case WalletsListSections.CAROUSEL: {
          const shouldShowTotalBalance = isTotalBalanceEnabled && wallets.length > 1;
          return shouldShowTotalBalance ? (
            <View style={stylesHook.walletsListWrapper}>
              <TotalWalletsBalance />
            </View>
          ) : (
            <View style={[styles.listHeaderBack, stylesHook.listHeaderBack]}>
              <Text
                textBreakStrategy="simple"
                style={[styles.listHeaderText, stylesHook.listHeaderText]}
                numberOfLines={2}
                adjustsFontSizeToFit={true}
              >
                {`${loc.wallets.wallets}${'  '}`}
              </Text>
            </View>
          );
        }
        default:
          return null;
      }
    },
    [
      sizeClass,
      isTotalBalanceEnabled,
      renderListHeaderComponent,
      stylesHook.listHeaderBack,
      stylesHook.listHeaderText,
      stylesHook.walletsListWrapper,
      wallets.length,
    ],
  );

  const renderSectionFooter = useCallback(
    (section: { section: { key: any } }) => {
      switch (section.section.key) {
        case WalletsListSections.TRANSACTIONS:
          if (dataSource.length === 0 && !isLoading) {
            return (
              <View style={styles.footerRoot} testID="NoTransactionsMessage">
                <Text style={styles.footerEmpty}>{loc.wallets.list_empty_txs1}</Text>
                <Text style={styles.footerStart}>{loc.wallets.list_empty_txs2}</Text>
              </View>
            );
          } else {
            return null;
          }
        default:
          return null;
      }
    },
    [dataSource.length, isLoading],
  );

  const onScanButtonPressed = useCallback(() => {
    scanQrHelper().then(onBarScanned);
  }, [onBarScanned]);

  const pasteFromClipboard = useCallback(async () => {
    onBarScanned(await getClipboardContent());
  }, [onBarScanned]);

  const sendButtonLongPress = useCallback(async () => {
    const isClipboardEmpty = (await getClipboardContent())?.trim().length === 0;

    const options = [loc._.cancel, loc.wallets.list_long_choose, loc.wallets.list_long_scan];
    if (!isClipboardEmpty) {
      options.push(loc.wallets.paste_from_clipboard);
    }

    const props = { title: loc.send.header, options, cancelButtonIndex: 0 };

    const anchor = findNodeHandle(walletActionButtonsRef.current);

    if (anchor) {
      options.push(String(anchor));
    }

    ActionSheet.showActionSheetWithOptions(props, buttonIndex => {
      switch (buttonIndex) {
        case 0:
          break;
        case 1:
          fs.showImagePickerAndReadImage()
            .then(onBarScanned)
            .catch(error => {
              triggerHapticFeedback(HapticFeedbackTypes.NotificationError);
              presentAlert({ title: loc.errors.error, message: error.message });
            });
          break;
        case 2:
          scanQrHelper().then(onBarScanned);
          break;
        case 3:
          if (!isClipboardEmpty) {
            pasteFromClipboard();
          }
          break;
      }
    });
  }, [onBarScanned, pasteFromClipboard]);

  const renderScanButton = useCallback(() => {
    if (wallets.length > 0) {
      return (
        <>
          <FloatButtonsBottomFade />
          <FContainer ref={walletActionButtonsRef}>
            <FButton
              onPress={onScanButtonPressed}
              onLongPress={sendButtonLongPress}
              icon={<Image resizeMode="stretch" source={scanImage} />}
              text={loc.send.details_scan}
              testID="HomeScreenScanButton"
            />
          </FContainer>
        </>
      );
    } else {
      return null;
    }
  }, [onScanButtonPressed, scanImage, sendButtonLongPress, wallets.length]);

  const sectionListKeyExtractor = useCallback((item: any, index: any) => {
    if (typeof item === 'string') return item;
    const txKey = item?.hash || item?.txid;
    if (txKey && item?.walletID) return `${txKey}_${item.walletID}`;
    return txKey || `${item}${index}`;
  }, []);

  const refreshProps =
    isDesktop || (isElectrumDisabled && !isBtcWallet(wallets[currentWalletIndex.current])) ? {} : { refreshing: isLoading, onRefresh };

  const sections: SectionData[] = useMemo(() => [{ key: WalletsListSections.TRANSACTIONS, data: dataSource }], [dataSource]);

  return (
    <ArtworkSkinSurface active={artworkSkin} skin={selectedSkin}>
      {sizeClass !== SizeClass.Large && (
        <>
          <View testID="WalletsPinnedHeader" style={[styles.pinnedHeader, stylesHook.safeHorizontal]}>
            {/* Only an oversized header (landscape or large text) scrolls within
                its own bounds. Scrolling transactions never moves this area. */}
            <ScrollView
              testID="WalletsHeaderOverflow"
              style={styles.headerOverflow}
              bounces={false}
              showsVerticalScrollIndicator={false}
              contentInsetAdjustmentBehavior="never"
              automaticallyAdjustContentInsets={false}
            >
              {renderSectionHeader({ section: { key: WalletsListSections.CAROUSEL } })}
              {renderWalletsCarousel()}
            </ScrollView>
          </View>
          <View style={stylesHook.safeHorizontal}>{renderListHeaderComponent()}</View>
        </>
      )}
      <View testID="WalletsTransactionViewport" style={styles.transactionViewport}>
        <SafeAreaSectionList<ExtendedTransaction, SectionData>
          testID="Wallets"
          style={artworkSkin ? artworkStyles.transparent : undefined}
          renderItem={renderSectionItem}
          keyExtractor={sectionListKeyExtractor}
          initialNumToRender={10}
          renderSectionFooter={renderSectionFooter}
          sections={sections}
          floatingButtonHeight={floatingButtonHeight}
          maxToRenderPerBatch={10}
          updateCellsBatchingPeriod={50}
          ignoreTopInset={true}
          // The native navigation header already handles the top inset. This
          // list starts below Transactions; rows clip here without a divider.
          contentInsetAdjustmentBehavior="never"
          automaticallyAdjustContentInsets={false}
          automaticallyAdjustsScrollIndicatorInsets={false}
          stickySectionHeadersEnabled={false}
          {...refreshProps}
        />
      </View>
      {renderScanButton()}
    </ArtworkSkinSurface>
  );
};

export default WalletsList;

const artworkStyles = StyleSheet.create({ transparent: { backgroundColor: 'transparent' } });

const styles = StyleSheet.create({
  transactionsTitle: { fontSize: 22, textTransform: 'uppercase' },
  headerOverflow: { flexGrow: 0 },
  pinnedHeader: {
    maxHeight: '60%',
    flexShrink: 0,
  },
  transactionViewport: {
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
  },
  listHeaderBack: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    minHeight: 56,
  },
  listHeaderText: {
    fontWeight: 'bold',
    fontSize: 24,
    marginVertical: 16,
    flexWrap: 'wrap',
    flexShrink: 1,
  },
  footerRoot: {
    top: 80,
    height: 160,
    marginBottom: 80,
  },
  footerEmpty: {
    fontSize: 18,
    color: '#9aa0aa',
    textAlign: 'center',
  },
  footerStart: {
    fontSize: 18,
    color: '#9aa0aa',
    textAlign: 'center',
    fontWeight: '600',
  },
});
