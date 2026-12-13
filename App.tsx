import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Linking from 'expo-linking';
import { StatusBar } from 'expo-status-bar';
import * as ImagePicker from 'expo-image-picker';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  useColorScheme,
  useWindowDimensions,
  View,
} from 'react-native';
import RevenueCatUI, { PAYWALL_RESULT } from 'react-native-purchases-ui';
import type { PurchasesPackage } from 'react-native-purchases';
import {
  CURRENCIES,
  convertPrice,
  Currency,
  CurrencyRates,
  fetchRateSnapshot,
  formatPrice,
  getCurrencySymbol,
  parseRateSnapshot,
} from './currency';
import { useRevenueCat, WORTHLY_PRO_ENTITLEMENT } from './useRevenueCat';
import { requestItemValuation } from './valuationApi';

type Condition = 'New' | 'Like New' | 'Good' | 'Fair';

type Estimate = {
  itemName: string;
  condition: Condition;
  minPrice: number;
  maxPrice: number;
  currency: Currency;
  valueFactors: string[];
  resellTips: string[];
};

type ScanRecord = Estimate & {
  id: string;
  scannedAt: string;
  imageBase64: string;
  imageMimeType: string;
};

const HISTORY_KEY = '@worthly/recent-scans';
const CURRENCY_KEY = '@worthly/currency';
const RATES_KEY = '@worthly/currency-rates';
const SCAN_USAGE_KEY = '@worthly/daily-scan-usage';
const SIMULATED_PRO_KEY = '@worthly/simulated-pro';
const FREE_HISTORY_LIMIT = 10;
const MAX_RETAINED_SCAN_PHOTOS = 10;
const HISTORY_PAGE_SIZE = 10;
const FREE_SCANS_PER_DAY = 5;
const AI_VALUATION_DISCLAIMER =
  'Valuations are AI-generated estimates for informational purposes only and do not constitute formal appraisals.';
const REVENUECAT_PLANS = [
  { productId: 'monthly', label: 'Monthly', billing: 'Auto-renews monthly' },
  { productId: 'yearly', label: 'Yearly', billing: 'Auto-renews yearly' },
  { productId: 'lifetime', label: 'Lifetime', billing: 'One-time purchase' },
] as const;

type DailyScanUsage = {
  date: string;
  count: number;
};

function getLocalDateKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const palettes = {
  light: {
    background: '#F4F7F3',
    surface: '#FFFFFF',
    text: '#18241E',
    muted: '#68766E',
    border: '#E1E9E2',
    accent: '#207451',
    accentSoft: '#E6F3EB',
    badge: '#F0F3EF',
    danger: '#A63F35',
    dangerSoft: '#FBEDEA',
  },
  dark: {
    background: '#0E1712',
    surface: '#17231C',
    text: '#F1F6F1',
    muted: '#A5B3AA',
    border: '#2A3A30',
    accent: '#8DD4A9',
    accentSoft: '#20382A',
    badge: '#25332A',
    danger: '#FFB4A8',
    dangerSoft: '#402923',
  },
};

function isEstimate(value: unknown, currency: Currency): value is Estimate {
  if (!value || typeof value !== 'object') return false;
  const estimate = value as Record<string, unknown>;
  const conditions: Condition[] = ['New', 'Like New', 'Good', 'Fair'];
  return (
    typeof estimate.itemName === 'string' &&
    estimate.itemName.trim().length > 0 &&
    typeof estimate.condition === 'string' &&
    conditions.includes(estimate.condition as Condition) &&
    typeof estimate.minPrice === 'number' &&
    Number.isFinite(estimate.minPrice) &&
    estimate.minPrice >= 0 &&
    typeof estimate.maxPrice === 'number' &&
    Number.isFinite(estimate.maxPrice) &&
    estimate.maxPrice >= estimate.minPrice &&
    estimate.currency === currency &&
    Array.isArray(estimate.valueFactors) &&
    estimate.valueFactors.length === 3 &&
    estimate.valueFactors.every((factor) => typeof factor === 'string') &&
    Array.isArray(estimate.resellTips) &&
    estimate.resellTips.length === 2 &&
    estimate.resellTips.every((tip) => typeof tip === 'string')
  );
}

function imageDataUri(scan: ScanRecord): string | null {
  if (!scan.imageBase64) return null;
  return `data:${scan.imageMimeType};base64,${scan.imageBase64}`;
}

function isPurchaseCancelled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'userCancelled' in error &&
    error.userCancelled === true
  );
}

export default function App() {
  const colorScheme = useColorScheme();
  const colors = palettes[colorScheme === 'dark' ? 'dark' : 'light'];
  const { width } = useWindowDimensions();
  const isWide = width >= 720;
  const [currency, setCurrency] = useState<Currency>('USD');
  const [rates, setRates] = useState<CurrencyRates>({ USD: 1 });
  const [ratesUpdatedAt, setRatesUpdatedAt] = useState<string | null>(null);
  const [history, setHistory] = useState<ScanRecord[]>([]);
  const [visibleHistoryCount, setVisibleHistoryCount] = useState(HISTORY_PAGE_SIZE);
  const [currentScan, setCurrentScan] = useState<ScanRecord | null>(null);
  const [selectedImage, setSelectedImage] = useState<string | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [historyMessage, setHistoryMessage] = useState<string | null>(null);
  const [ratesMessage, setRatesMessage] = useState<string | null>(null);
  const [usageMessage, setUsageMessage] = useState<string | null>(null);
  const [dailyUsage, setDailyUsage] = useState<DailyScanUsage>({
    date: getLocalDateKey(),
    count: 0,
  });
  const [today, setToday] = useState(getLocalDateKey());
  const [simulatedPro, setSimulatedPro] = useState(false);
  const [storageReady, setStorageReady] = useState(false);
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [currencyPickerVisible, setCurrencyPickerVisible] = useState(false);
  const [paywallVisible, setPaywallVisible] = useState(false);
  const [currencySearch, setCurrencySearch] = useState('');
  const [purchasingPackageId, setPurchasingPackageId] = useState<string | null>(null);
  const scanLock = useRef(false);
  const {
    customerInfo,
    offering,
    isConfigured: revenueCatConfigured,
    isLoading: revenueCatLoading,
    error: revenueCatError,
    refreshCustomerInfo,
    refreshOfferings,
    purchasePackage: purchaseRevenueCatPackage,
    restorePurchases: restoreRevenueCatPurchases,
  } = useRevenueCat();
  const hasPaidEntitlement = Boolean(customerInfo?.entitlements.active[WORTHLY_PRO_ENTITLEMENT]);
  const isPro = hasPaidEntitlement || (__DEV__ && simulatedPro);
  const purchasePlans = REVENUECAT_PLANS.flatMap((plan) => {
    const packageToPurchase = offering?.availablePackages.find(
      (candidate) => candidate.product.identifier === plan.productId,
    );
    return packageToPurchase ? [{ ...plan, packageToPurchase }] : [];
  });
  const scansUsedToday = dailyUsage.date === today ? dailyUsage.count : 0;
  const scansRemaining = Math.max(0, FREE_SCANS_PER_DAY - scansUsedToday);
  const visibleHistory = isPro
    ? history.slice(0, visibleHistoryCount)
    : history.slice(0, FREE_HISTORY_LIMIT);
  useEffect(() => {
    let isMounted = true;
    const timer = setInterval(() => setToday(getLocalDateKey()), 60_000);

    async function loadStoredData() {
      let stored: Map<string, string | null>;
      try {
        const values = await AsyncStorage.multiGet([
          HISTORY_KEY,
          CURRENCY_KEY,
          RATES_KEY,
          SCAN_USAGE_KEY,
          SIMULATED_PRO_KEY,
        ]);
        stored = new Map(values);
      } catch (error) {
        if (isMounted) {
          setHistoryMessage(
            error instanceof Error
              ? `Couldn't load saved app data: ${error.message}`
              : 'Could not load saved app data from this device.',
          );
          setUsageMessage('The daily scan limit could not be loaded. Delete local data before scanning again.');
          setStorageReady(true);
        }
        return;
      }
      if (!isMounted) return;

      const storedHistory = stored.get(HISTORY_KEY);
      if (storedHistory) {
        try {
          const parsed: unknown = JSON.parse(storedHistory);
          if (!Array.isArray(parsed)) {
            throw new Error('Saved scan history has an unexpected format.');
          }
          setHistory(parsed as ScanRecord[]);
        } catch (error) {
          setHistoryMessage(
            error instanceof Error
              ? `Couldn't load recent scans: ${error.message}`
              : 'Could not load recent scans from this device.',
          );
        }
      }

      const storedCurrency = stored.get(CURRENCY_KEY);
      if (storedCurrency && CURRENCIES.some(({ code }) => code === storedCurrency)) {
        setCurrency(storedCurrency as Currency);
      }

      const storedRates = stored.get(RATES_KEY);
      if (storedRates) {
        try {
          const cachedSnapshot = parseRateSnapshot(JSON.parse(storedRates));
          if (cachedSnapshot) {
            setRates(cachedSnapshot.rates);
            setRatesUpdatedAt(cachedSnapshot.updatedAt);
          }
        } catch {
          setRatesMessage('Saved exchange rates were unreadable. Fetching current rates.');
        }
      }

      const currentDate = getLocalDateKey();
      const storedUsage = stored.get(SCAN_USAGE_KEY);
      if (storedUsage) {
        try {
          const parsed: unknown = JSON.parse(storedUsage);
          if (
            !parsed ||
            typeof parsed !== 'object' ||
            typeof (parsed as Record<string, unknown>).date !== 'string' ||
            typeof (parsed as Record<string, unknown>).count !== 'number' ||
            !Number.isInteger((parsed as Record<string, unknown>).count) ||
            ((parsed as Record<string, unknown>).count as number) < 0
          ) {
            throw new Error('Saved daily scan usage has an unexpected format.');
          }
          const usage = parsed as DailyScanUsage;
          const activeUsage =
            usage.date === currentDate ? usage : { date: currentDate, count: 0 };
          setDailyUsage(activeUsage);
          if (usage.date !== currentDate) {
            try {
              await AsyncStorage.setItem(SCAN_USAGE_KEY, JSON.stringify(activeUsage));
            } catch (error) {
              setUsageMessage(
                error instanceof Error
                  ? `Today's scan limit could not be saved: ${error.message}`
                  : "Today's scan limit could not be saved.",
              );
            }
          }
        } catch (error) {
          setUsageMessage(
            error instanceof Error
              ? `Couldn't load the daily scan limit: ${error.message}`
              : "Couldn't load the daily scan limit.",
          );
        }
      } else {
        setDailyUsage({ date: currentDate, count: 0 });
      }

      setSimulatedPro(stored.get(SIMULATED_PRO_KEY) === 'true');
      setStorageReady(true);

      try {
        const snapshot = await fetchRateSnapshot();
        if (!isMounted) return;
        setRates(snapshot.rates);
        setRatesUpdatedAt(snapshot.updatedAt);
        try {
          await AsyncStorage.setItem(RATES_KEY, JSON.stringify(snapshot));
          if (isMounted) setRatesMessage(null);
        } catch (error) {
          if (isMounted) {
            setRatesMessage(
              error instanceof Error
                ? `Exchange rates loaded but could not be saved: ${error.message}`
                : 'Exchange rates loaded but could not be saved.',
            );
          }
        }
      } catch (error) {
        if (!isMounted) return;
        setRatesMessage(
          error instanceof Error
            ? `Live exchange rates are unavailable: ${error.message}`
            : 'Live exchange rates are unavailable.',
        );
      }
    }

    void loadStoredData();

    return () => {
      isMounted = false;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!storageReady || dailyUsage.date === today) return;
    const resetUsage = { date: today, count: 0 };
    void AsyncStorage.setItem(SCAN_USAGE_KEY, JSON.stringify(resetUsage))
      .then(() => {
        setDailyUsage(resetUsage);
        setUsageMessage(null);
      })
      .catch((error: unknown) => {
        setUsageMessage(
          error instanceof Error
            ? `Today's scan limit could not be saved: ${error.message}`
            : "Today's scan limit could not be saved.",
        );
      });
  }, [dailyUsage.date, storageReady, today]);

  async function analyzeImage(
    base64: string,
    mimeType: string,
  ): Promise<Estimate> {
    const result = await requestItemValuation(base64, mimeType);
    if (!isEstimate(result, 'USD')) {
      throw new Error('The AI estimate did not match the required format. Please try again.');
    }
    return result;
  }

  async function chooseImage(source: 'camera' | 'library') {
    if (scanLock.current) return;
    scanLock.current = true;
    setErrorMessage(null);
    setHistoryMessage(null);
    try {
      if (!storageReady) {
        throw new Error('Worthly is still loading your saved settings. Please try again in a moment.');
      }
      if (!isPro && usageMessage) {
        throw new Error('The daily scan limit could not be saved. Check your device storage before scanning again.');
      }
      const currentUsage = dailyUsage.date === getLocalDateKey() ? dailyUsage.count : 0;
      if (!isPro && currentUsage >= FREE_SCANS_PER_DAY) {
        if (revenueCatLoading) {
          throw new Error('Checking your Worthly Pro access. Please try again in a moment.');
        }
        setPaywallVisible(true);
        return;
      }

      if (source === 'camera' && process.env.EXPO_OS !== 'web') {
        const permission = await ImagePicker.requestCameraPermissionsAsync();
        if (!permission.granted) {
          throw new Error('Camera access is needed to take a photo. You can allow access in settings or upload an image.');
        }
      }

      const options: ImagePicker.ImagePickerOptions = {
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 0.6,
        base64: true,
      };
      const result =
        source === 'camera'
          ? await ImagePicker.launchCameraAsync(options)
          : await ImagePicker.launchImageLibraryAsync(options);
      if (result.canceled) return;

      const asset = result.assets[0];
      if (!asset.base64) {
        throw new Error('Could not read the selected photo. Please choose another image.');
      }
      const mimeType = asset.mimeType || 'image/jpeg';
      const uri = `data:${mimeType};base64,${asset.base64}`;
      setSelectedImage(uri);
      setCurrentScan(null);
      setIsAnalyzing(true);

      const estimate = await analyzeImage(asset.base64, mimeType);
      const scanDate = getLocalDateKey();
      const currentCount = dailyUsage.date === scanDate ? dailyUsage.count : 0;
      if (!isPro && currentCount >= FREE_SCANS_PER_DAY) {
        if (revenueCatLoading) {
          throw new Error('Checking your Worthly Pro access. Please try again in a moment.');
        }
        setCurrentScan(null);
        setSelectedImage(null);
        setPaywallVisible(true);
        return;
      }
      if (!isPro) {
        const updatedUsage = { date: scanDate, count: currentCount + 1 };
        await AsyncStorage.setItem(SCAN_USAGE_KEY, JSON.stringify(updatedUsage));
        setDailyUsage(updatedUsage);
      }

      const scan: ScanRecord = {
        ...estimate,
        id: `${Date.now()}`,
        scannedAt: new Date().toISOString(),
        imageBase64: asset.base64,
        imageMimeType: mimeType,
      };
      const updatedHistory = [scan, ...history].map((record, index) => ({
        ...record,
        imageBase64: index < MAX_RETAINED_SCAN_PHOTOS ? record.imageBase64 : '',
      }));
      setCurrentScan(scan);
      setHistory(updatedHistory);
      setVisibleHistoryCount((count) => Math.max(count, HISTORY_PAGE_SIZE));
      try {
        await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(updatedHistory));
      } catch (error) {
        setHistoryMessage(
          error instanceof Error
            ? `Estimate created, but it couldn't be saved to recent scans: ${error.message}`
            : 'Estimate created, but it could not be saved to recent scans.',
        );
      }
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Something went wrong while analyzing this photo.',
      );
    } finally {
      setIsAnalyzing(false);
      scanLock.current = false;
    }
  }

  function displayPrice(value: number, from: Currency): string {
    const converted = convertPrice(value, from, currency, rates);
    return converted === null ? 'Rate unavailable' : formatPrice(converted, currency);
  }

  async function selectCurrency(selectedCurrency: Currency) {
    if (!rates[selectedCurrency]) {
      setRatesMessage(`Rates for ${selectedCurrency} are not available right now.`);
      return;
    }
    try {
      await AsyncStorage.setItem(CURRENCY_KEY, selectedCurrency);
      setCurrency(selectedCurrency);
      setCurrencyPickerVisible(false);
      setCurrencySearch('');
    } catch (error) {
      setRatesMessage(
        error instanceof Error
          ? `Couldn't save your currency choice: ${error.message}`
          : "Couldn't save your currency choice.",
      );
    }
  }

  async function setDeveloperPro(enabled: boolean) {
    try {
      await AsyncStorage.setItem(SIMULATED_PRO_KEY, `${enabled}`);
      setSimulatedPro(enabled);
    } catch (error) {
      Alert.alert(
        'Could not save test setting',
        error instanceof Error ? error.message : 'Please try again.',
      );
    }
  }

  async function openExternalUrl(url: string) {
    try {
      await Linking.openURL(url);
    } catch (error) {
      Alert.alert(
        'Could not open link',
        error instanceof Error ? error.message : 'Please try again later.',
      );
    }
  }

  async function restorePurchases() {
    if (!revenueCatConfigured) {
      Alert.alert('Restore purchases unavailable', revenueCatError ?? 'RevenueCat is not configured for this build.');
      return;
    }
    try {
      const restoredInfo = await restoreRevenueCatPurchases();
      const restoredPro = Boolean(restoredInfo.entitlements.active[WORTHLY_PRO_ENTITLEMENT]);
      Alert.alert(
        restoredPro ? 'Purchases restored' : 'No active purchase found',
        restoredPro
          ? 'Worthly Pro access has been restored.'
          : 'No Worthly Pro purchase was found for this store account.',
      );
    } catch (error) {
      Alert.alert(
        'Could not restore purchases',
        error instanceof Error ? error.message : 'Please try again later.',
      );
    }
  }

  async function purchaseSelectedPackage(
    packageToPurchase: PurchasesPackage,
    planLabel: string,
  ) {
    if (!revenueCatConfigured) {
      Alert.alert('Purchases unavailable', revenueCatError ?? 'RevenueCat is not configured for this build.');
      return;
    }
    setPurchasingPackageId(packageToPurchase.identifier);
    try {
      const updatedInfo = await purchaseRevenueCatPackage(packageToPurchase);
      if (updatedInfo.entitlements.active[WORTHLY_PRO_ENTITLEMENT]) {
        setPaywallVisible(false);
        Alert.alert('Worthly Pro is active', `${planLabel} access has been activated.`);
      } else {
        Alert.alert(
          'Purchase pending',
          'The store has not activated Worthly Pro yet. Check your store account or try restoring purchases.',
        );
      }
    } catch (error) {
      if (!isPurchaseCancelled(error)) {
        Alert.alert(
          'Purchase failed',
          error instanceof Error ? error.message : 'The purchase could not be completed.',
        );
      }
    } finally {
      setPurchasingPackageId(null);
    }
  }

  async function presentRevenueCatPaywall() {
    if (!revenueCatConfigured) {
      Alert.alert('Paywall unavailable', revenueCatError ?? 'RevenueCat is not configured for this build.');
      return;
    }
    try {
      const currentOffering = offering ?? (await refreshOfferings());
      if (!currentOffering) {
        Alert.alert(
          'No paywall available',
          'Create a current Offering and publish a RevenueCat Paywall in your RevenueCat dashboard.',
        );
        return;
      }
      const result = await RevenueCatUI.presentPaywall({
        offering: currentOffering,
        displayCloseButton: true,
      });
      if (result === PAYWALL_RESULT.PURCHASED || result === PAYWALL_RESULT.RESTORED) {
        try {
          const updatedInfo = await refreshCustomerInfo();
          if (updatedInfo.entitlements.active[WORTHLY_PRO_ENTITLEMENT]) {
            setPaywallVisible(false);
          }
        } catch (error) {
          Alert.alert(
            'Could not refresh subscription status',
            error instanceof Error ? error.message : 'Reopen Worthly to refresh access.',
          );
        }
      } else if (result === PAYWALL_RESULT.ERROR || result === PAYWALL_RESULT.NOT_PRESENTED) {
        Alert.alert(
          'Paywall could not be shown',
          'Check that the RevenueCat Offering has a published Paywall and available products.',
        );
      }
    } catch (error) {
      Alert.alert(
        'Paywall error',
        error instanceof Error ? error.message : 'The RevenueCat Paywall could not be presented.',
      );
    }
  }

  async function presentCustomerCenter() {
    if (!revenueCatConfigured) {
      Alert.alert('Subscription management unavailable', revenueCatError ?? 'RevenueCat is not configured for this build.');
      return;
    }
    try {
      await RevenueCatUI.presentCustomerCenter();
      await refreshCustomerInfo();
    } catch (error) {
      Alert.alert(
        'Could not open Customer Center',
        error instanceof Error ? error.message : 'Please try again later.',
      );
    }
  }

  function confirmDeleteAllData() {
    Alert.alert(
      'Delete all local data?',
      'This permanently deletes saved scan history, photos, currency preferences, daily scan usage, and test-mode settings from this device.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete all data',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              try {
                await AsyncStorage.multiRemove([
                  HISTORY_KEY,
                  CURRENCY_KEY,
                  RATES_KEY,
                  SCAN_USAGE_KEY,
                  SIMULATED_PRO_KEY,
                ]);
                const resetUsage = { date: getLocalDateKey(), count: 0 };
                setHistory([]);
                setVisibleHistoryCount(HISTORY_PAGE_SIZE);
                setCurrentScan(null);
                setSelectedImage(null);
                setCurrency('USD');
                setRates({ USD: 1 });
                setRatesUpdatedAt(null);
                setDailyUsage(resetUsage);
                setSimulatedPro(false);
                setUsageMessage(null);
                setHistoryMessage(null);
                setRatesMessage(null);
                setSettingsVisible(false);
                try {
                  const snapshot = await fetchRateSnapshot();
                  await AsyncStorage.setItem(RATES_KEY, JSON.stringify(snapshot));
                  setRates(snapshot.rates);
                  setRatesUpdatedAt(snapshot.updatedAt);
                } catch (error) {
                  setRatesMessage(
                    error instanceof Error
                      ? `Exchange rates are unavailable: ${error.message}`
                      : 'Exchange rates are unavailable.',
                  );
                }
              } catch (error) {
                Alert.alert(
                  'Could not delete local data',
                  error instanceof Error ? error.message : 'Please try again.',
                );
              }
            })();
          },
        },
      ],
    );
  }

  function startAnotherScan() {
    setCurrentScan(null);
    setSelectedImage(null);
    setErrorMessage(null);
    setHistoryMessage(null);
  }

  function viewPastScan(scan: ScanRecord) {
    setCurrentScan(scan);
    setSelectedImage(imageDataUri(scan));
    setErrorMessage(null);
    setHistoryMessage(null);
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <StatusBar style={colorScheme === 'dark' ? 'light' : 'dark'} />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.page}>
          <View style={styles.topBar}>
            <View style={styles.brand}>
              <View style={[styles.brandMark, { backgroundColor: colors.accent }]}>
                <Text style={styles.brandMarkText}>W</Text>
              </View>
              <View>
                <Text style={[styles.brandName, { color: colors.text }]}>Worthly</Text>
                <Text style={[styles.brandSubtitle, { color: colors.muted }]}>Price Calculator</Text>
              </View>
            </View>
            <View style={styles.headerActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Choose currency, currently ${currency}`}
                onPress={() => setCurrencyPickerVisible(true)}
                style={[styles.headerButton, { backgroundColor: colors.surface, borderColor: colors.border }]}
              >
                <Text style={[styles.headerButtonText, { color: colors.text }]}>
                  {getCurrencySymbol(currency)} {currency}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open settings and legal"
                onPress={() => setSettingsVisible(true)}
                style={[styles.settingsButton, { backgroundColor: colors.surface, borderColor: colors.border }]}
              >
                <Text style={[styles.settingsButtonText, { color: colors.text }]}>☰</Text>
              </Pressable>
            </View>
          </View>

          {currentScan ? (
            <View style={styles.resultPage}>
              <Pressable onPress={startAnotherScan} style={styles.backLink}>
                <Text style={[styles.backLinkText, { color: colors.accent }]}>‹  Back to Worthly</Text>
              </Pressable>
              <Text style={[styles.pageTitle, { color: colors.text }]}>Your estimate</Text>
              <Text style={[styles.pageDescription, { color: colors.muted }]}>
                A helpful starting point for your next sale.
              </Text>
              <View style={[styles.resultLayout, isWide && styles.resultLayoutWide]}>
                {selectedImage ? (
                  <Image
                    accessibilityLabel={`Photo of ${currentScan.itemName}`}
                    source={{ uri: selectedImage }}
                    style={{
                      width: isWide ? '42%' : '100%',
                      height: isWide ? 430 : 260,
                      minHeight: isWide ? 430 : undefined,
                      borderRadius: 22,
                      backgroundColor: '#E7ECE8',
                    }}
                    resizeMode="cover"
                  />
                ) : null}
                <View style={[styles.resultCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                  <View style={styles.resultCardTop}>
                    <Text style={[styles.eyebrow, { color: colors.muted }]}>ESTIMATED RESALE VALUE</Text>
                    <Text style={[styles.priceRange, { color: colors.text }]}>
                      {displayPrice(currentScan.minPrice, currentScan.currency)} –{' '}
                      {displayPrice(currentScan.maxPrice, currentScan.currency)}
                    </Text>
                    {ratesMessage ? (
                      <Text style={[styles.inlineNote, { color: colors.muted }]}>{ratesMessage}</Text>
                    ) : null}
                    <View style={styles.itemHeading}>
                      <Text style={[styles.itemName, { color: colors.text }]}>{currentScan.itemName}</Text>
                      <Text
                        style={[
                          styles.conditionBadge,
                          {
                            backgroundColor: colors.badge,
                            color:
                              currentScan.condition === 'New' || currentScan.condition === 'Like New'
                                ? colors.accent
                                : colors.muted,
                          },
                        ]}
                      >
                        {currentScan.condition}
                      </Text>
                    </View>
                  </View>
                  <View style={[styles.separator, { backgroundColor: colors.border }]} />
                  <Text style={[styles.sectionTitle, { color: colors.text }]}>What shapes the value</Text>
                  {currentScan.valueFactors.map((factor, index) => (
                    <View key={`${index}-${factor}`} style={styles.bulletRow}>
                      <View style={[styles.bullet, { backgroundColor: colors.accent }]} />
                      <Text style={[styles.bodyText, { color: colors.muted }]}>{factor}</Text>
                    </View>
                  ))}
                  <Text style={[styles.sectionTitle, styles.tipsHeading, { color: colors.text }]}>Resell smarter</Text>
                  {currentScan.resellTips.map((tip, index) => (
                    <View key={`${index}-${tip}`} style={styles.tipRow}>
                      <Text style={[styles.tipNumber, { color: colors.accent }]}>{`0${index + 1}`}</Text>
                      <Text style={[styles.bodyText, { color: colors.muted }]}>{tip}</Text>
                    </View>
                  ))}
                  <Text style={[styles.disclaimer, { color: colors.muted }]}>
                    {AI_VALUATION_DISCLAIMER}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={startAnotherScan}
                    style={[styles.primaryButton, { backgroundColor: colors.accent }]}
                  >
                    <Text style={styles.primaryButtonText}>Scan Another Item</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          ) : (
            <View style={styles.home}>
              <View style={styles.intro}>
                <Text style={[styles.kicker, { color: colors.accent }]}>THE SMARTER WAY TO SELL</Text>
                <Text style={[styles.pageTitle, { color: colors.text }]}>
                  Know what it’s{'\n'}worth.
                </Text>
                <Text style={[styles.pageDescription, { color: colors.muted }]}>
                  Snap a photo and get a thoughtful resale estimate in seconds.
                </Text>
              </View>

              <View style={[styles.scanQuotaCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                <View style={styles.scanQuotaCopy}>
                  <Text style={[styles.scanQuotaTitle, { color: colors.text }]}>
                    {isPro ? 'Worthly Pro · Unlimited scans' : `${scansRemaining} of ${FREE_SCANS_PER_DAY} free scans left today`}
                  </Text>
                  <Text style={[styles.scanQuotaSubtitle, { color: colors.muted }]}>
                    {hasPaidEntitlement
                      ? 'Your Worthly Pro entitlement is active.'
                      : simulatedPro && __DEV__
                        ? 'Developer test-mode Pro access is active.'
                        : 'Your free scans reset each day.'}
                  </Text>
                </View>
                {!isPro ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setPaywallVisible(true)}
                    style={[styles.upgradeButton, { backgroundColor: colors.accentSoft }]}
                  >
                    <Text style={[styles.upgradeButtonText, { color: colors.accent }]}>Upgrade</Text>
                  </Pressable>
                ) : null}
              </View>
              {usageMessage ? (
                <Text style={[styles.inlineError, { color: colors.danger }]}>{usageMessage}</Text>
              ) : null}
              {ratesMessage ? (
                <Text style={[styles.inlineNote, { color: colors.muted }]}>{ratesMessage}</Text>
              ) : ratesUpdatedAt ? (
                <Text style={[styles.inlineNote, { color: colors.muted }]}>
                  Indicative rates from ExchangeRate-API, updated {ratesUpdatedAt}. Not for transactions.
                </Text>
              ) : null}

              <View style={[styles.actions, isWide && styles.actionsWide]}>
                <Pressable
                  accessibilityRole="button"
                  disabled={isAnalyzing || !storageReady || (!isPro && Boolean(usageMessage))}
                  onPress={() => void chooseImage('camera')}
                  style={[
                    styles.actionCard,
                    { backgroundColor: colors.accent, borderColor: colors.accent },
                    isAnalyzing && styles.disabled,
                  ]}
                >
                  <View style={styles.actionIcon}>
                    <Text style={styles.actionIconText}>⌾</Text>
                  </View>
                  <View style={styles.actionCopy}>
                    <Text style={styles.actionTitle}>Take Photo</Text>
                    <Text style={styles.actionSubtitle}>Use your camera</Text>
                  </View>
                  <Text style={styles.actionArrow}>↗</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={isAnalyzing || !storageReady || (!isPro && Boolean(usageMessage))}
                  onPress={() => void chooseImage('library')}
                  style={[
                    styles.actionCard,
                    { backgroundColor: colors.surface, borderColor: colors.border },
                    isAnalyzing && styles.disabled,
                  ]}
                >
                  <View style={[styles.actionIcon, { backgroundColor: colors.accentSoft }]}>
                    <Text style={[styles.actionIconText, { color: colors.accent }]}>↥</Text>
                  </View>
                  <View style={styles.actionCopy}>
                    <Text style={[styles.actionTitle, { color: colors.text }]}>Upload Photo</Text>
                    <Text style={[styles.actionSubtitle, { color: colors.muted }]}>Choose from your files</Text>
                  </View>
                  <Text style={[styles.actionArrow, { color: colors.muted }]}>↗</Text>
                </Pressable>
              </View>

              {isAnalyzing ? (
                <View style={[styles.loadingCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                  <ActivityIndicator color={colors.accent} size="large" />
                  <View style={styles.loadingCopy}>
                    <Text style={[styles.loadingTitle, { color: colors.text }]}>Taking a closer look…</Text>
                    <Text style={[styles.bodyText, { color: colors.muted }]}>
                      Worthly is identifying your item and estimating its value.
                    </Text>
                  </View>
                </View>
              ) : null}

              {errorMessage ? (
                <View style={[styles.messageCard, { backgroundColor: colors.dangerSoft }]}>
                  <Text style={[styles.messageText, { color: colors.danger }]}>{errorMessage}</Text>
                </View>
              ) : null}

              <View style={styles.historySection}>
                <View style={styles.historyHeader}>
                  <Text style={[styles.sectionTitle, { color: colors.text }]}>Recent Scans</Text>
                  {history.length > 0 ? (
                    <Text style={[styles.historyCount, { color: colors.muted }]}>
                      {isPro ? `${history.length} saved` : `${visibleHistory.length} shown`}
                    </Text>
                  ) : null}
                </View>
                {historyMessage ? (
                  <Text style={[styles.historyMessage, { color: colors.danger }]}>{historyMessage}</Text>
                ) : null}
                {!isPro && history.length > FREE_HISTORY_LIMIT ? (
                  <View style={[styles.historyUpgrade, { backgroundColor: colors.accentSoft }]}>
                    <Text style={[styles.bodyText, { color: colors.text }]}>
                      Showing the latest {FREE_HISTORY_LIMIT} scans. Worthly Pro unlocks your full valuation history.
                    </Text>
                    <Pressable accessibilityRole="button" onPress={() => setPaywallVisible(true)}>
                      <Text style={[styles.upgradeButtonText, { color: colors.accent }]}>Unlock full history</Text>
                    </Pressable>
                  </View>
                ) : null}
                {visibleHistory.length > 0 ? (
                  <View style={styles.historyList}>
                    {visibleHistory.map((scan) => (
                      <Pressable
                        accessibilityRole="button"
                        key={scan.id}
                        onPress={() => viewPastScan(scan)}
                        style={[styles.historyItem, { backgroundColor: colors.surface, borderColor: colors.border }]}
                      >
                        {scan.imageBase64 ? (
                          <Image
                            accessibilityLabel={`Photo of ${scan.itemName}`}
                            source={{ uri: imageDataUri(scan) ?? undefined }}
                            style={styles.historyImage}
                          />
                        ) : (
                          <View style={[styles.historyImagePlaceholder, { backgroundColor: colors.accentSoft }]}>
                            <Text style={[styles.historyImagePlaceholderText, { color: colors.accent }]}>W</Text>
                          </View>
                        )}
                        <View style={styles.historyItemCopy}>
                          <Text numberOfLines={1} style={[styles.historyItemName, { color: colors.text }]}>
                            {scan.itemName}
                          </Text>
                          <Text style={[styles.historyItemMeta, { color: colors.muted }]}>
                            {scan.condition} · {new Date(scan.scannedAt).toLocaleDateString()}
                          </Text>
                        </View>
                        <Text style={[styles.historyPrice, { color: colors.text }]}>
                          {displayPrice(scan.minPrice, scan.currency)}
                        </Text>
                        <Text style={[styles.historyArrow, { color: colors.muted }]}>›</Text>
                      </Pressable>
                    ))}
                  </View>
                ) : (
                  <View style={[styles.emptyHistory, { borderColor: colors.border }]}>
                    <View style={[styles.emptyIcon, { backgroundColor: colors.accentSoft }]}>
                      <Text style={[styles.emptyIconText, { color: colors.accent }]}>✦</Text>
                    </View>
                    <View>
                      <Text style={[styles.emptyTitle, { color: colors.text }]}>Your scans live here</Text>
                      <Text style={[styles.bodyText, { color: colors.muted }]}>
                        Estimates you create will be saved on this device.
                      </Text>
                    </View>
                  </View>
                )}
                {isPro && history.length > visibleHistory.length ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setVisibleHistoryCount((count) => count + HISTORY_PAGE_SIZE)}
                    style={[styles.loadOlderButton, { borderColor: colors.border }]}
                  >
                    <Text style={[styles.settingsActionText, { color: colors.accent }]}>Load older scans</Text>
                  </Pressable>
                ) : null}
              </View>
              <Text style={[styles.footerNote, { color: colors.muted }]}>
                Your photos and scan history stay on this device.
              </Text>
            </View>
          )}
        </View>
      </ScrollView>

      <Modal
        animationType="slide"
        onRequestClose={() => setSettingsVisible(false)}
        transparent
        visible={settingsVisible}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close settings"
            onPress={() => setSettingsVisible(false)}
            style={StyleSheet.absoluteFill}
          />
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <View style={styles.modalHeader}>
              <Text style={[styles.modalTitle, { color: colors.text }]}>Settings &amp; Legal</Text>
              <Pressable accessibilityRole="button" onPress={() => setSettingsVisible(false)} hitSlop={12}>
                <Text style={[styles.modalClose, { color: colors.muted }]}>×</Text>
              </Pressable>
            </View>
            <ScrollView contentContainerStyle={styles.modalContent} keyboardShouldPersistTaps="handled">
              <Text style={[styles.settingsLabel, { color: colors.text }]}>Currency</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => setCurrencyPickerVisible(true)}
                style={[styles.settingsAction, { borderColor: colors.border }]}
              >
                <Text style={[styles.settingsActionText, { color: colors.text }]}>
                  {getCurrencySymbol(currency)} {currency} · Change currency
                </Text>
                <Text style={[styles.settingsChevron, { color: colors.muted }]}>›</Text>
              </Pressable>

              <Text style={[styles.settingsLabel, { color: colors.text }]}>Subscription</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void restorePurchases()}
                style={[styles.settingsAction, { borderColor: colors.border }]}
              >
                <Text style={[styles.settingsActionText, { color: colors.text }]}>Restore Purchases</Text>
                <Text style={[styles.settingsChevron, { color: colors.muted }]}>›</Text>
              </Pressable>
              {revenueCatError ? (
                <Text style={[styles.inlineNote, { color: colors.danger }]}>{revenueCatError}</Text>
              ) : revenueCatLoading ? (
                <Text style={[styles.inlineNote, { color: colors.muted }]}>Checking subscription status…</Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => void presentCustomerCenter()}
                style={[styles.settingsAction, { borderColor: colors.border }]}
              >
                <Text style={[styles.settingsActionText, { color: colors.text }]}>Open Customer Center</Text>
                <Text style={[styles.settingsChevron, { color: colors.muted }]}>›</Text>
              </Pressable>
              <Text style={[styles.bodyText, { color: colors.muted }]}>
                You can cancel anytime in Google Play. Open subscriptions to review or cancel a plan.
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void openExternalUrl('https://play.google.com/store/account/subscriptions')}
                style={[styles.settingsAction, { borderColor: colors.border }]}
              >
                <Text style={[styles.settingsActionText, { color: colors.text }]}>Manage / Cancel Subscription</Text>
                <Text style={[styles.settingsChevron, { color: colors.muted }]}>↗</Text>
              </Pressable>

              {__DEV__ ? (
                <View style={[styles.testModeRow, { borderColor: colors.border }]}>
                  <View style={styles.testModeCopy}>
                    <Text style={[styles.settingsActionText, { color: colors.text }]}>
                      Developer / Test Mode: Simulate Pro Unlock
                    </Text>
                    <Text style={[styles.bodyText, { color: colors.muted }]}>
                      Local testing only. This switch is hidden in production builds.
                    </Text>
                  </View>
                  <Switch
                    accessibilityLabel="Developer / Test Mode: Simulate Pro Unlock"
                    onValueChange={(enabled) => void setDeveloperPro(enabled)}
                    trackColor={{ false: colors.border, true: colors.accent }}
                    value={simulatedPro}
                  />
                </View>
              ) : null}

              <Text style={[styles.settingsLabel, { color: colors.text }]}>AI valuation disclaimer</Text>
              <Text style={[styles.bodyText, { color: colors.muted }]}>{AI_VALUATION_DISCLAIMER}</Text>

              <Text style={[styles.settingsLabel, { color: colors.text }]}>Legal &amp; support</Text>
              <Pressable
                accessibilityRole="link"
                onPress={() =>
                  void openExternalUrl(
                    'https://rickytriesstuff.github.io/worthly-price-calculator/privacy-policy.html',
                  )
                }
                style={[styles.settingsAction, { borderColor: colors.border }]}
              >
                <Text style={[styles.settingsActionText, { color: colors.accent }]}>Privacy Policy</Text>
                <Text style={[styles.settingsChevron, { color: colors.muted }]}>↗</Text>
              </Pressable>
              <Pressable
                accessibilityRole="link"
                onPress={() =>
                  void openExternalUrl(
                    'https://rickytriesstuff.github.io/worthly-price-calculator/terms.html',
                  )
                }
                style={[styles.settingsAction, { borderColor: colors.border }]}
              >
                <Text style={[styles.settingsActionText, { color: colors.accent }]}>Terms of Service</Text>
                <Text style={[styles.settingsChevron, { color: colors.muted }]}>↗</Text>
              </Pressable>
              <Pressable
                accessibilityRole="link"
                onPress={() => void openExternalUrl('mailto:realrick114@gmail.com')}
                style={[styles.settingsAction, { borderColor: colors.border }]}
              >
                <Text style={[styles.settingsActionText, { color: colors.accent }]}>Contact Support</Text>
                <Text style={[styles.settingsChevron, { color: colors.muted }]}>↗</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={confirmDeleteAllData}
                style={[styles.deleteButton, { borderColor: colors.danger }]}
              >
                <Text style={[styles.deleteButtonText, { color: colors.danger }]}>
                  Delete All Scan History &amp; Local Data
                </Text>
              </Pressable>
            </ScrollView>
          </View>
        </View>
      </Modal>

      <Modal
        animationType="slide"
        onRequestClose={() => {
          setCurrencyPickerVisible(false);
          setCurrencySearch('');
        }}
        transparent
        visible={currencyPickerVisible}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close currency selector"
            onPress={() => {
              setCurrencyPickerVisible(false);
              setCurrencySearch('');
            }}
            style={StyleSheet.absoluteFill}
          />
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <View style={styles.modalHeader}>
              <View>
                <Text style={[styles.modalTitle, { color: colors.text }]}>Choose currency</Text>
                <Text style={[styles.bodyText, { color: colors.muted }]}>
                  Indicative daily rates from ExchangeRate-API, converted from USD. For information only, not transactions.
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setCurrencyPickerVisible(false);
                  setCurrencySearch('');
                }}
                hitSlop={12}
              >
                <Text style={[styles.modalClose, { color: colors.muted }]}>×</Text>
              </Pressable>
            </View>
            <TextInput
              accessibilityLabel="Search currencies"
              onChangeText={setCurrencySearch}
              placeholder="Search name or code"
              placeholderTextColor={colors.muted}
              style={[styles.searchInput, { backgroundColor: colors.background, borderColor: colors.border, color: colors.text }]}
              value={currencySearch}
            />
            <ScrollView keyboardShouldPersistTaps="handled">
              {CURRENCIES.filter(({ code, name }) =>
                `${code} ${name} ${getCurrencySymbol(code)}`
                  .toLowerCase()
                  .includes(currencySearch.trim().toLowerCase()),
              ).map(({ code, name }) => {
                const available = Boolean(rates[code]);
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: currency === code, disabled: !available }}
                    disabled={!available}
                    key={code}
                    onPress={() => void selectCurrency(code)}
                    style={[
                      styles.currencyRow,
                      { borderBottomColor: colors.border },
                      !available && styles.disabled,
                    ]}
                  >
                    <Text style={[styles.currencySymbol, { color: colors.accent }]}>
                      {getCurrencySymbol(code)}
                    </Text>
                    <View style={styles.currencyDescription}>
                      <Text style={[styles.currencyCode, { color: colors.text }]}>{code}</Text>
                      <Text style={[styles.currencyName, { color: colors.muted }]}>{name}</Text>
                    </View>
                    {currency === code ? (
                      <Text style={[styles.selectedCurrency, { color: colors.accent }]}>Selected</Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
            {ratesMessage ? (
              <Text style={[styles.inlineNote, { color: colors.danger }]}>{ratesMessage}</Text>
            ) : ratesUpdatedAt ? (
              <Text style={[styles.inlineNote, { color: colors.muted }]}>Rates updated {ratesUpdatedAt}</Text>
            ) : (
              <Text style={[styles.inlineNote, { color: colors.muted }]}>Loading exchange rates…</Text>
            )}
          </View>
        </View>
      </Modal>

      <Modal
        animationType="slide"
        onRequestClose={() => setPaywallVisible(false)}
        transparent
        visible={paywallVisible}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close upgrade dialog"
            onPress={() => setPaywallVisible(false)}
            style={StyleSheet.absoluteFill}
          />
          <View style={[styles.modalCard, styles.paywallCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <View style={styles.modalHeader}>
              <Text style={[styles.modalTitle, { color: colors.text }]}>Upgrade to Worthly Pro</Text>
              <Pressable accessibilityRole="button" onPress={() => setPaywallVisible(false)} hitSlop={12}>
                <Text style={[styles.modalClose, { color: colors.muted }]}>×</Text>
              </Pressable>
            </View>
            <View style={styles.paywallBenefits}>
              {['Unlimited Daily Scans', 'Full Valuation History', 'Ad-Free Experience'].map((benefit) => (
                <View key={benefit} style={styles.benefitRow}>
                  <Text style={[styles.benefitCheck, { color: colors.accent }]}>✓</Text>
                  <Text style={[styles.bodyText, { color: colors.text }]}>{benefit}</Text>
                </View>
              ))}
            </View>
            {revenueCatError ? (
              <Text style={[styles.inlineNote, { color: colors.danger }]}>{revenueCatError}</Text>
            ) : null}
            {purchasePlans.length > 0 ? (
              <View style={styles.paywallPlans}>
                {purchasePlans.map((plan) => (
                  <Pressable
                    accessibilityRole="button"
                    disabled={purchasingPackageId !== null}
                    key={plan.productId}
                    onPress={() =>
                      void purchaseSelectedPackage(plan.packageToPurchase, plan.label)
                    }
                    style={[
                      styles.planButton,
                      { backgroundColor: colors.accent, opacity: purchasingPackageId ? 0.6 : 1 },
                    ]}
                  >
                    <View style={styles.planButtonCopy}>
                      <Text style={styles.primaryButtonText}>{plan.label}</Text>
                      <Text style={styles.planBillingText}>{plan.billing}</Text>
                    </View>
                    <Text style={styles.planPriceText}>
                      {purchasingPackageId === plan.packageToPurchase.identifier
                        ? 'Processing…'
                        : plan.packageToPurchase.product.priceString}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : (
              <View style={[styles.messageCard, { backgroundColor: colors.accentSoft }]}>
                <Text style={[styles.messageText, { color: colors.text }]}>
                  {revenueCatLoading
                    ? 'Loading plans…'
                    : 'No purchase plans are available. Configure the lifetime, yearly, and monthly products in your RevenueCat Offering.'}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  disabled={!revenueCatConfigured}
                  onPress={() => void refreshOfferings().catch((error: unknown) =>
                    Alert.alert(
                      'Could not load plans',
                      error instanceof Error ? error.message : 'Please try again later.',
                    ),
                  )}
                  style={[styles.secondaryButton, { borderColor: colors.border }]}
                >
                  <Text style={[styles.settingsActionText, { color: colors.accent }]}>Refresh plans</Text>
                </Pressable>
              </View>
            )}
            <Text style={[styles.bodyText, { color: colors.muted }]}>
              Prices are shown by Google Play for your region. Monthly and yearly subscriptions renew automatically unless canceled at least 24 hours before renewal in Google Play. Lifetime access is a one-time purchase.
            </Text>
            <Pressable
              accessibilityRole="button"
              disabled={!revenueCatConfigured}
              onPress={() => void presentRevenueCatPaywall()}
              style={[styles.primaryButton, { backgroundColor: colors.accent, opacity: revenueCatConfigured ? 1 : 0.6 }]}
            >
              <Text style={styles.primaryButtonText}>Open RevenueCat Paywall</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={!revenueCatConfigured}
              onPress={() => void restorePurchases()}
              style={[
                styles.secondaryButton,
                { borderColor: colors.border, opacity: revenueCatConfigured ? 1 : 0.6 },
              ]}
            >
              <Text style={[styles.settingsActionText, { color: colors.text }]}>Restore Purchases</Text>
            </Pressable>
            <Text style={[styles.inlineNote, { color: colors.muted }]}>
              Development builds use RevenueCat Test Store. Live Google Play purchases require configured Play products and a production SDK key.
            </Text>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scrollContent: { flexGrow: 1, paddingBottom: 48 },
  page: { width: '100%', maxWidth: 1000, alignSelf: 'center', paddingHorizontal: 24 },
  topBar: {
    minHeight: 92,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#B8C6BA',
  },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  brandMark: { width: 42, height: 42, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  brandMarkText: { color: '#FFFFFF', fontSize: 21, fontWeight: '800' },
  brandName: { fontSize: 18, fontWeight: '800', letterSpacing: -0.5 },
  brandSubtitle: { fontSize: 12, marginTop: 1 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  headerButton: {
    minHeight: 40,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 11,
    justifyContent: 'center',
  },
  headerButtonText: { fontSize: 12, fontWeight: '700' },
  settingsButton: {
    width: 40,
    height: 40,
    borderWidth: 1,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingsButtonText: { fontSize: 19, fontWeight: '700' },
  scanQuotaCard: {
    minHeight: 72,
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  scanQuotaCopy: { flex: 1, gap: 4 },
  scanQuotaTitle: { fontSize: 14, fontWeight: '700' },
  scanQuotaSubtitle: { fontSize: 11, lineHeight: 16 },
  upgradeButton: { paddingVertical: 10, paddingHorizontal: 13, borderRadius: 10 },
  upgradeButtonText: { fontSize: 12, fontWeight: '700' },
  inlineError: { fontSize: 12, lineHeight: 18, marginTop: 10 },
  inlineNote: { fontSize: 11, lineHeight: 17, marginTop: 8 },
  home: { paddingTop: 52 },
  intro: { marginBottom: 32 },
  kicker: { fontSize: 11, fontWeight: '800', letterSpacing: 1.8, marginBottom: 14 },
  pageTitle: { fontSize: 42, lineHeight: 48, fontWeight: '800', letterSpacing: -1.7 },
  pageDescription: { fontSize: 16, lineHeight: 24, marginTop: 12, maxWidth: 510 },
  actions: { gap: 14 },
  actionsWide: { flexDirection: 'row' },
  actionCard: {
    flex: 1,
    minHeight: 118,
    borderWidth: 1,
    borderRadius: 22,
    padding: 20,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  actionIcon: {
    width: 44,
    height: 44,
    borderRadius: 15,
    backgroundColor: 'rgba(255,255,255,0.18)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionIconText: { color: '#FFFFFF', fontSize: 25, fontWeight: '500' },
  actionCopy: { flex: 1 },
  actionTitle: { color: '#FFFFFF', fontSize: 17, fontWeight: '700' },
  actionSubtitle: { color: 'rgba(255,255,255,0.76)', fontSize: 13, marginTop: 5 },
  actionArrow: { color: '#FFFFFF', fontSize: 18 },
  disabled: { opacity: 0.55 },
  loadingCard: {
    marginTop: 18,
    padding: 20,
    borderWidth: 1,
    borderRadius: 18,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  loadingCopy: { flex: 1, gap: 5 },
  loadingTitle: { fontSize: 15, fontWeight: '700' },
  bodyText: { fontSize: 13, lineHeight: 20 },
  messageCard: { marginTop: 18, borderRadius: 14, padding: 14 },
  messageText: { fontSize: 13, lineHeight: 20 },
  historySection: { marginTop: 48 },
  historyHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 },
  sectionTitle: { fontSize: 16, fontWeight: '700' },
  historyCount: { fontSize: 12 },
  historyMessage: { fontSize: 12, lineHeight: 18, marginBottom: 12 },
  historyUpgrade: { borderRadius: 13, padding: 13, marginBottom: 12, gap: 8 },
  historyList: { gap: 9 },
  historyItem: {
    minHeight: 74,
    borderWidth: 1,
    borderRadius: 16,
    padding: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  historyItemCopy: { flex: 1, gap: 5 },
  historyImage: { width: 52, height: 52, borderRadius: 11, backgroundColor: '#E7ECE8' },
  historyImagePlaceholder: { width: 52, height: 52, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  historyImagePlaceholderText: { fontSize: 18, fontWeight: '800' },
  historyItemName: { fontSize: 14, fontWeight: '700' },
  historyItemMeta: { fontSize: 11 },
  historyPrice: { fontSize: 13, fontWeight: '700' },
  historyArrow: { fontSize: 22, paddingLeft: 2 },
  loadOlderButton: {
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 12,
    marginTop: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyHistory: {
    borderWidth: 1,
    borderStyle: 'dashed',
    borderRadius: 18,
    padding: 18,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  emptyIcon: { width: 40, height: 40, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  emptyIconText: { fontSize: 19, fontWeight: '700' },
  emptyTitle: { fontSize: 14, fontWeight: '700', marginBottom: 3 },
  footerNote: { fontSize: 11, textAlign: 'center', marginTop: 28 },
  resultPage: { paddingTop: 28 },
  backLink: { alignSelf: 'flex-start', marginBottom: 22 },
  backLinkText: { fontSize: 14, fontWeight: '700' },
  resultLayout: { gap: 16, marginTop: 28 },
  resultLayoutWide: { flexDirection: 'row', alignItems: 'stretch' },
  resultCard: { flex: 1, padding: 24, borderWidth: 1, borderRadius: 22 },
  resultCardTop: { gap: 9 },
  eyebrow: { fontSize: 10, fontWeight: '800', letterSpacing: 1.3 },
  priceRange: { fontSize: 27, lineHeight: 34, fontWeight: '800', letterSpacing: -0.8 },
  itemHeading: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 9, marginTop: 2 },
  itemName: { fontSize: 16, fontWeight: '700' },
  conditionBadge: { fontSize: 11, fontWeight: '700', paddingHorizontal: 9, paddingVertical: 5, borderRadius: 20 },
  separator: { height: 1, marginVertical: 19 },
  bulletRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginTop: 11 },
  bullet: { width: 6, height: 6, borderRadius: 3, marginTop: 7 },
  tipsHeading: { marginTop: 23, marginBottom: 1 },
  tipRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 11, marginTop: 11 },
  tipNumber: { fontSize: 11, fontWeight: '800', marginTop: 2 },
  disclaimer: { fontSize: 11, lineHeight: 17, marginTop: 22 },
  primaryButton: { minHeight: 50, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginTop: 18 },
  primaryButtonText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.48)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 18,
  },
  modalCard: {
    width: '100%',
    maxWidth: 560,
    maxHeight: '90%',
    borderWidth: 1,
    borderRadius: 22,
    padding: 20,
  },
  paywallCard: { maxWidth: 480 },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 15,
  },
  modalTitle: { fontSize: 20, fontWeight: '800', flexShrink: 1 },
  modalClose: { fontSize: 28, lineHeight: 30, paddingHorizontal: 4 },
  modalContent: { gap: 10, paddingBottom: 8 },
  settingsLabel: { fontSize: 13, fontWeight: '800', marginTop: 10 },
  settingsAction: {
    minHeight: 48,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 13,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  settingsActionText: { fontSize: 13, fontWeight: '700', flexShrink: 1 },
  settingsChevron: { fontSize: 20 },
  testModeRow: {
    minHeight: 70,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  testModeCopy: { flex: 1, gap: 5 },
  deleteButton: {
    minHeight: 48,
    borderWidth: 1,
    borderRadius: 12,
    marginTop: 14,
    paddingHorizontal: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteButtonText: { fontSize: 12, fontWeight: '700', textAlign: 'center' },
  searchInput: {
    minHeight: 46,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 13,
    marginBottom: 6,
  },
  currencyRow: {
    minHeight: 58,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 7,
    gap: 12,
  },
  currencySymbol: { width: 28, fontSize: 17, fontWeight: '700', textAlign: 'center' },
  currencyDescription: { flex: 1, gap: 2 },
  currencyCode: { fontSize: 13, fontWeight: '700' },
  currencyName: { fontSize: 11 },
  selectedCurrency: { fontSize: 11, fontWeight: '700' },
  paywallBenefits: { gap: 12, marginBottom: 18 },
  benefitRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  benefitCheck: { fontSize: 17, fontWeight: '800' },
  paywallPlans: { gap: 10, marginBottom: 16 },
  planButton: {
    minHeight: 62,
    borderRadius: 14,
    paddingHorizontal: 15,
    paddingVertical: 11,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  planButtonCopy: { flex: 1, gap: 4 },
  planBillingText: { color: 'rgba(255,255,255,0.82)', fontSize: 11 },
  planPriceText: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
  secondaryButton: {
    minHeight: 48,
    borderWidth: 1,
    borderRadius: 14,
    marginTop: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
