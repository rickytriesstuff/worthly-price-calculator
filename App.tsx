import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Linking from 'expo-linking';
import { StatusBar } from 'expo-status-bar';
import * as ImagePicker from 'expo-image-picker';
import * as Haptics from 'expo-haptics';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import type { ImageResult } from 'expo-image-manipulator';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useRef, useState } from 'react';
import {
  AppState,
  Animated,
  Alert,
  Easing,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import RevenueCatUI, { PAYWALL_RESULT } from 'react-native-purchases-ui';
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
  newRetailPrice?: number;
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
const INTRO_SEEN_KEY = '@worthly/intro-seen';
const CURRENCY_KEY = '@worthly/currency';
const RATES_KEY = '@worthly/currency-rates';
const SCAN_USAGE_KEY = '@worthly/daily-scan-usage';
// Clear the old developer simulation flag when users delete local app data.
const SIMULATED_PRO_KEY = '@worthly/simulated-pro';
const FREE_HISTORY_LIMIT = 10;
const MAX_RETAINED_SCAN_PHOTOS = 10;
const HISTORY_PAGE_SIZE = 10;
const FREE_SCANS_PER_DAY = 3;
const FREE_SCAN_LIMIT_MESSAGE = `You have used all ${FREE_SCANS_PER_DAY} free scans for today. Upgrade to Worthly Pro or try again after your scans reset at midnight local time.`;
const HOME_SHOWCASE = [
  {
    source: require('./assets/showcase-gaming-setup.mp4'),
    title: 'Gaming setup',
    price: 12_000,
    suffix: '',
  },
  {
    source: require('./assets/showcase-porsche.mp4'),
    title: 'Porsche',
    price: 225_000,
    suffix: '',
  },
  {
    source: require('./assets/showcase-pokemon-cards.mp4'),
    title: 'Pokémon cards',
    price: 500,
    suffix: '+',
  },
] as const;
const AI_VALUATION_DISCLAIMER =
  'Valuations are AI-generated estimates for informational purposes only and do not constitute formal appraisals.';
const SCAN_STEPS = [
  'Identifying brand & model…',
  'Checking brand-new retail price…',
  'Calculating used resale value…',
];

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
  dark: {
    background: '#060D0A',
    surface: '#12261D',
    text: '#F2FFF8',
    muted: '#9BB8A8',
    border: '#244234',
    accent: '#10B981',
    accentSoft: '#0B2C20',
    badge: '#163B2B',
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
    (estimate.newRetailPrice === undefined ||
      (typeof estimate.newRetailPrice === 'number' &&
        Number.isFinite(estimate.newRetailPrice) &&
        estimate.newRetailPrice >= 0)) &&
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

async function compressPhoto(uri: string, originalWidth: number): Promise<ImageResult> {
  const context = ImageManipulator.manipulate(uri, { maxWidth: 800 });
  let renderedImage: Awaited<ReturnType<typeof context.renderAsync>> | null = null;
  try {
    context.resize({ width: Math.min(originalWidth || 800, 800) });
    renderedImage = await context.renderAsync();
    return await renderedImage.saveAsync({
      format: SaveFormat.JPEG,
      compress: 0.7,
      base64: true,
    });
  } finally {
    renderedImage?.release();
    context.release();
  }
}

export async function showPaywallIfNeeded(): Promise<boolean> {
  const result = await RevenueCatUI.presentPaywallIfNeeded({
    requiredEntitlementIdentifier: WORTHLY_PRO_ENTITLEMENT,
  });
  switch (result) {
    case PAYWALL_RESULT.PURCHASED:
    case PAYWALL_RESULT.RESTORED:
    case PAYWALL_RESULT.NOT_PRESENTED:
      return true;
    default:
      return false;
  }
}

export default function App() {
  const colors = palettes.dark;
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
  const [activeScreen, setActiveScreen] = useState<'scanner' | 'history'>('scanner');
  const [welcomeVisible, setWelcomeVisible] = useState(false);
  const [scanStep, setScanStep] = useState(0);
  const [showcaseIndex, setShowcaseIndex] = useState(0);
  const [showcasePlaybackError, setShowcasePlaybackError] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [historyMessage, setHistoryMessage] = useState<string | null>(null);
  const [ratesMessage, setRatesMessage] = useState<string | null>(null);
  const [usageMessage, setUsageMessage] = useState<string | null>(null);
  const [dailyUsage, setDailyUsage] = useState<DailyScanUsage>({
    date: getLocalDateKey(),
    count: 0,
  });
  const [today, setToday] = useState(getLocalDateKey());
  const [storageReady, setStorageReady] = useState(false);
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [currencyPickerVisible, setCurrencyPickerVisible] = useState(false);
  const [currencySearch, setCurrencySearch] = useState('');
  const scanLock = useRef(false);
  const showcaseIndexRef = useRef(0);
  const showcaseActiveRef = useRef(false);
  const showcaseTransitionRef = useRef(false);
  const showcasePlayer = useVideoPlayer(HOME_SHOWCASE[0].source, (player) => {
    player.muted = true;
    player.volume = 0;
    player.loop = false;
    player.keepScreenOnWhilePlaying = false;
    player.play();
  });
  const [scanLine] = useState(() => new Animated.Value(0));
  const [scanPulse] = useState(() => new Animated.Value(0));
  const [demoScanProgress] = useState(() => new Animated.Value(0));
  const [welcomeMotion] = useState(() => new Animated.Value(0));
  const [resultMotion] = useState(() => new Animated.Value(0));
  const [welcomeCtaScale] = useState(() => new Animated.Value(1));
  const {
    customerInfo,
    isConfigured: revenueCatConfigured,
    isLoading: revenueCatLoading,
    error: revenueCatError,
    refreshCustomerInfo,
    restorePurchases: restoreRevenueCatPurchases,
  } = useRevenueCat();
  const hasPaidEntitlement = Boolean(customerInfo?.entitlements.active[WORTHLY_PRO_ENTITLEMENT]);
  const isPro = hasPaidEntitlement;
  const showcaseItem = HOME_SHOWCASE[showcaseIndex];
  const convertedShowcasePrice = convertPrice(showcaseItem.price, 'USD', currency, rates);
  const showcasePrice = `${
    convertedShowcasePrice === null
      ? formatPrice(showcaseItem.price, 'USD')
      : new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency,
          maximumFractionDigits: 0,
        }).format(convertedShowcasePrice)
  }${showcaseItem.suffix}`;
  const isShowcaseActive =
    activeScreen === 'scanner' &&
    !currentScan &&
    !isAnalyzing &&
    !welcomeVisible &&
    !settingsVisible &&
    !currencyPickerVisible &&
    !showcasePlaybackError;
  const scansUsedToday = dailyUsage.date === today ? dailyUsage.count : 0;
  const scansRemaining = Math.max(0, FREE_SCANS_PER_DAY - scansUsedToday);
  const visibleHistory = isPro
    ? history.slice(0, visibleHistoryCount)
    : history.slice(0, FREE_HISTORY_LIMIT);
  const estimatedValueScore =
    currentScan?.newRetailPrice
      ? Math.max(
        0,
        Math.min(
          100,
          Math.round(
            (((currentScan.minPrice + currentScan.maxPrice) / 2) /
              currentScan.newRetailPrice) *
              100,
          ),
        ),
      )
      : null;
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
          INTRO_SEEN_KEY,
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

      if (stored.get(INTRO_SEEN_KEY) !== 'true') {
        setWelcomeVisible(true);
      }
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
    if (!welcomeVisible && (activeScreen !== 'scanner' || currentScan || isAnalyzing)) {
      return undefined;
    }
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(welcomeMotion, {
          toValue: 1,
          duration: 1800,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(welcomeMotion, {
          toValue: 0,
          duration: 1800,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [activeScreen, currentScan, isAnalyzing, welcomeMotion, welcomeVisible]);

  useEffect(() => {
    if (!currentScan) return undefined;
    resultMotion.setValue(0);
    const animation = Animated.spring(resultMotion, {
      toValue: 1,
      damping: 17,
      stiffness: 140,
      mass: 0.8,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [currentScan, resultMotion]);

  useEffect(() => {
    if (!isAnalyzing) return undefined;
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(scanLine, {
          toValue: 1,
          duration: 1500,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(scanLine, {
          toValue: 0,
          duration: 1500,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ]),
    );
    animation.start();
    const ringAnimation = Animated.loop(
      Animated.sequence([
        Animated.timing(scanPulse, {
          toValue: 1,
          duration: 1200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(scanPulse, {
          toValue: 0,
          duration: 1200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    ringAnimation.start();
    const stepTimer = setInterval(
      () => setScanStep((step) => Math.min(step + 1, SCAN_STEPS.length - 1)),
      2400,
    );
    const hapticTimer =
      process.env.EXPO_OS === 'web'
        ? null
        : setInterval(() => void Haptics.selectionAsync(), 1900);
    return () => {
      animation.stop();
      ringAnimation.stop();
      clearInterval(stepTimer);
      if (hapticTimer) clearInterval(hapticTimer);
      scanLine.setValue(0);
      scanPulse.setValue(0);
    };
  }, [isAnalyzing, scanLine, scanPulse]);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      const updateVisibility = () => {
        if (document.visibilityState === 'visible' && showcaseActiveRef.current) {
          showcasePlayer.play();
        } else {
          showcasePlayer.pause();
        }
      };
      updateVisibility();
      document.addEventListener('visibilitychange', updateVisibility);
      return () => {
        document.removeEventListener('visibilitychange', updateVisibility);
      };
    }

    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && showcaseActiveRef.current) {
        showcasePlayer.play();
      } else {
        showcasePlayer.pause();
      }
    });
    return () => subscription.remove();
  }, [showcasePlayer]);

  useEffect(() => {
    const statusSubscription = showcasePlayer.addListener(
      'statusChange',
      ({ status, error }) => {
        if (status === 'error') {
          setShowcasePlaybackError(error?.message ?? 'The sample preview could not be played.');
        } else if (status === 'readyToPlay') {
          setShowcasePlaybackError(null);
          if (showcaseActiveRef.current) showcasePlayer.play();
        }
      },
    );
    const endSubscription = showcasePlayer.addListener('playToEnd', () => {
      if (showcaseTransitionRef.current) return;
      showcaseTransitionRef.current = true;
      const nextIndex = (showcaseIndexRef.current + 1) % HOME_SHOWCASE.length;
      showcaseIndexRef.current = nextIndex;
      void showcasePlayer
        .replaceAsync(HOME_SHOWCASE[nextIndex].source)
        .then(() => {
          setShowcaseIndex(nextIndex);
          setShowcasePlaybackError(null);
          showcaseTransitionRef.current = false;
          if (showcaseActiveRef.current) showcasePlayer.play();
        })
        .catch((error: unknown) => {
          setShowcaseIndex(nextIndex);
          showcaseTransitionRef.current = false;
          setShowcasePlaybackError(
            error instanceof Error ? error.message : 'The next sample preview could not be loaded.',
          );
        });
    });
    return () => {
      statusSubscription.remove();
      endSubscription.remove();
    };
  }, [showcasePlayer]);

  useEffect(() => {
    showcaseActiveRef.current = isShowcaseActive;
    if (isShowcaseActive) showcasePlayer.play();
    else showcasePlayer.pause();
  }, [isShowcaseActive, showcasePlayer]);

  useEffect(() => {
    if (
      !storageReady ||
      activeScreen !== 'scanner' ||
      currentScan ||
      isAnalyzing ||
      welcomeVisible ||
      settingsVisible ||
      currencyPickerVisible ||
      showcasePlaybackError
    ) {
      return undefined;
    }
    demoScanProgress.setValue(0);
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(demoScanProgress, {
          toValue: 1,
          duration: 1900,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.delay(650),
        Animated.timing(demoScanProgress, {
          toValue: 0,
          duration: 0,
          useNativeDriver: true,
        }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [
    activeScreen,
    currentScan,
    currencyPickerVisible,
    demoScanProgress,
    isAnalyzing,
    showcasePlaybackError,
    settingsVisible,
    storageReady,
    welcomeVisible,
  ]);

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
    if (result.newRetailPrice === undefined) {
      throw new Error(
        'The valuation service did not return a brand-new retail estimate. Please try again after the service updates.',
      );
    }
    return result;
  }

  async function requireProAccess(): Promise<boolean> {
    if (process.env.EXPO_OS === 'web') return false;
    if (!revenueCatConfigured) {
      Alert.alert(
        'Paywall unavailable',
        revenueCatError ?? 'RevenueCat is not configured for this build.',
      );
      return false;
    }
    try {
      const accessAllowed = await showPaywallIfNeeded();
      if (!accessAllowed) return false;
      const updatedInfo = await refreshCustomerInfo();
      return Boolean(updatedInfo.entitlements.active[WORTHLY_PRO_ENTITLEMENT]);
    } catch (error) {
      Alert.alert(
        'Could not verify Worthly Pro',
        error instanceof Error ? error.message : 'Please try again later.',
      );
      return false;
    }
  }

  async function resetDailyScanUsageForTesting() {
    if (!__DEV__) return;
    const resetUsage = { date: getLocalDateKey(), count: 0 };
    try {
      await AsyncStorage.setItem(SCAN_USAGE_KEY, JSON.stringify(resetUsage));
      setDailyUsage(resetUsage);
      setUsageMessage(null);
      setErrorMessage(null);
    } catch (error) {
      setUsageMessage(
        error instanceof Error
          ? `Couldn't reset the test scan count: ${error.message}`
          : "Couldn't reset the test scan count.",
      );
    }
  }

  async function chooseImage(source: 'camera' | 'library') {
    if (scanLock.current) return;
    scanLock.current = true;
    setErrorMessage(null);
    setHistoryMessage(null);
    let hasProAccess = isPro;
    try {
      if (process.env.EXPO_OS !== 'web') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      }
      if (!storageReady) {
        throw new Error('Worthly is still loading your saved settings. Please try again in a moment.');
      }
      if (!hasProAccess && usageMessage) {
        throw new Error('The daily scan limit could not be saved. Check your device storage before scanning again.');
      }
      const currentUsage = dailyUsage.date === getLocalDateKey() ? dailyUsage.count : 0;
      if (!hasProAccess && currentUsage >= FREE_SCANS_PER_DAY) {
        if (revenueCatLoading) {
          throw new Error('Checking your Worthly Pro access. Please try again in a moment.');
        }
        hasProAccess = await requireProAccess();
        if (!hasProAccess) {
          setErrorMessage(FREE_SCAN_LIMIT_MESSAGE);
          return;
        }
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
      };
      const result =
        source === 'camera'
          ? await ImagePicker.launchCameraAsync(options)
          : await ImagePicker.launchImageLibraryAsync(options);
      if (result.canceled) return;

      const asset = result.assets[0];
      const compressed = await compressPhoto(asset.uri, asset.width || 800);
      if (!compressed.base64) {
        throw new Error('Could not process the selected photo. Please choose another image.');
      }
      const mimeType = 'image/jpeg';
      setSelectedImage(compressed.uri);
      setCurrentScan(null);
      setActiveScreen('scanner');
      setScanStep(0);
      setIsAnalyzing(true);

      const estimate = await analyzeImage(compressed.base64, mimeType);
      const scanDate = getLocalDateKey();
      const currentCount = dailyUsage.date === scanDate ? dailyUsage.count : 0;
      if (!hasProAccess && currentCount >= FREE_SCANS_PER_DAY) {
        if (revenueCatLoading) {
          throw new Error('Checking your Worthly Pro access. Please try again in a moment.');
        }
        hasProAccess = await requireProAccess();
        if (!hasProAccess) {
          setCurrentScan(null);
          setSelectedImage(null);
          setErrorMessage(FREE_SCAN_LIMIT_MESSAGE);
          return;
        }
      }
      if (!hasProAccess) {
        if (currentCount >= FREE_SCANS_PER_DAY) {
          setCurrentScan(null);
          setSelectedImage(null);
          return;
        }
        const updatedUsage = { date: scanDate, count: currentCount + 1 };
        await AsyncStorage.setItem(SCAN_USAGE_KEY, JSON.stringify(updatedUsage));
        setDailyUsage(updatedUsage);
      }

      const scan: ScanRecord = {
        ...estimate,
        id: `${Date.now()}`,
        scannedAt: new Date().toISOString(),
        imageBase64: compressed.base64,
        imageMimeType: mimeType,
      };
      const updatedHistory = [scan, ...history].map((record, index) => ({
        ...record,
        imageBase64: index < MAX_RETAINED_SCAN_PHOTOS ? record.imageBase64 : '',
      }));
      setCurrentScan(scan);
      setHistory(updatedHistory);
      if (process.env.EXPO_OS !== 'web') {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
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

  async function presentRevenueCatPaywall() {
    if (process.env.EXPO_OS === 'web') {
      setErrorMessage('Worthly Pro purchases are available in the Android app, not the web preview.');
      return;
    }
    if (!revenueCatConfigured) {
      Alert.alert('Paywall unavailable', revenueCatError ?? 'RevenueCat is not configured for this build.');
      return;
    }
    try {
      const result = await RevenueCatUI.presentPaywall();
      if (result === PAYWALL_RESULT.PURCHASED || result === PAYWALL_RESULT.RESTORED) {
        try {
          const updatedInfo = await refreshCustomerInfo();
          if (updatedInfo.entitlements.active[WORTHLY_PRO_ENTITLEMENT]) {
            return;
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
          'Check that the current RevenueCat Offering has a published Paywall and available products.',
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
      'This permanently deletes saved scan history, photos, currency preferences, and daily scan usage from this device.',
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
    setActiveScreen('scanner');
    setErrorMessage(null);
    setHistoryMessage(null);
  }

  function viewPastScan(scan: ScanRecord) {
    setCurrentScan(scan);
    setSelectedImage(imageDataUri(scan));
    setActiveScreen('scanner');
    setErrorMessage(null);
    setHistoryMessage(null);
  }

  async function dismissWelcome() {
    try {
      await AsyncStorage.setItem(INTRO_SEEN_KEY, 'true');
    } catch (error) {
      Alert.alert(
        'Could not save intro preference',
        error instanceof Error ? error.message : 'The intro may appear again next time.',
      );
    }
    if (process.env.EXPO_OS !== 'web') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
    setWelcomeVisible(false);
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.page}>
          <View style={[styles.topBar, styles.glassBar, { borderColor: colors.border }]}>
            <View style={styles.brand}>
              <View style={[styles.brandMark, { backgroundColor: colors.accent }]}>
                <Text style={styles.brandMarkText}>W</Text>
              </View>
              <View>
                <Text style={[styles.brandName, { color: colors.text }]}>Worthly</Text>
                <Text style={[styles.brandSubtitle, { color: colors.muted }]}>VALUE SCANNER</Text>
              </View>
            </View>
            <View style={styles.headerActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Choose currency, currently ${currency}`}
                onPress={() => setCurrencyPickerVisible(true)}
                style={[styles.headerButton, styles.headerPill, { backgroundColor: colors.surface, borderColor: colors.border }]}
              >
                <Text style={[styles.headerButtonText, { color: colors.text }]}>
                  {getCurrencySymbol(currency)} {currency}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open scan history, ${history.length} saved scans`}
                onPress={() => {
                  if (activeScreen === 'history') {
                    setActiveScreen('scanner');
                  } else {
                    if (!isAnalyzing) {
                      setCurrentScan(null);
                      setSelectedImage(null);
                    }
                    setActiveScreen('history');
                  }
                }}
                style={[styles.settingsButton, { backgroundColor: colors.surface, borderColor: colors.border }]}
              >
                <Text style={[styles.settingsButtonText, { color: colors.text }]}>◷</Text>
                {history.length > 0 ? (
                  <View style={styles.historyBadge}>
                    <Text style={styles.historyBadgeText}>{history.length > 99 ? '99+' : history.length}</Text>
                  </View>
                ) : null}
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

          {isAnalyzing ? (
            <View style={styles.scanningScreen}>
              <View style={styles.scanningHeading}>
                <Text style={[styles.kicker, { color: colors.accent }]}>WORTHLY AI</Text>
                <Text style={[styles.pageTitle, styles.scanTitle, { color: colors.text }]}>Reading the details</Text>
                <Text style={[styles.pageDescription, { color: colors.muted }]}>
                  A closer look at condition, retail, and resale.
                </Text>
              </View>
              <View style={styles.scanImageFrame}>
                {selectedImage ? (
                  <Image
                    accessibilityLabel="Photo being analyzed"
                    source={{ uri: selectedImage }}
                    style={styles.scanPreview}
                    resizeMode="cover"
                  />
                ) : null}
                <Animated.View
                  style={[
                    styles.scanRingOuter,
                    {
                      transform: [
                        {
                          scale: scanPulse.interpolate({
                            inputRange: [0, 1],
                            outputRange: [0.94, 1.06],
                          }),
                        },
                      ],
                      opacity: scanPulse.interpolate({
                        inputRange: [0, 1],
                        outputRange: [0.48, 1],
                      }),
                    },
                  ]}
                />
                <Animated.View
                  style={[
                    styles.scanRingInner,
                    {
                      transform: [
                        {
                          scale: scanPulse.interpolate({
                            inputRange: [0, 1],
                            outputRange: [1.06, 0.94],
                          }),
                        },
                      ],
                    },
                  ]}
                />
                <Animated.View
                  pointerEvents="none"
                  style={[
                    styles.scanLaser,
                    {
                      transform: [
                        {
                          translateY: scanLine.interpolate({
                            inputRange: [0, 1],
                            outputRange: [-130, 130],
                          }),
                        },
                      ],
                    },
                  ]}
                />
                <View style={[styles.scanCorner, styles.scanCornerTopLeft]} />
                <View style={[styles.scanCorner, styles.scanCornerTopRight]} />
                <View style={[styles.scanCorner, styles.scanCornerBottomLeft]} />
                <View style={[styles.scanCorner, styles.scanCornerBottomRight]} />
              </View>
              <View style={styles.scanStatusList}>
                {SCAN_STEPS.map((step, index) => (
                  <View key={step} style={styles.scanStatusRow}>
                    <View style={[styles.scanStatusDot, index <= scanStep && styles.scanStatusDotActive]} />
                    <Text style={[styles.scanStatusText, { color: index <= scanStep ? colors.text : colors.muted }]}>
                      {step}
                    </Text>
                    {index < scanStep ? <Text style={styles.scanStatusCheck}>✓</Text> : null}
                  </View>
                ))}
              </View>
              {errorMessage ? (
                <View style={[styles.messageCard, { backgroundColor: colors.dangerSoft }]}>
                  <Text style={[styles.messageText, { color: colors.danger }]}>{errorMessage}</Text>
                  <Pressable accessibilityRole="button" onPress={startAnotherScan}>
                    <Text style={[styles.settingsActionText, { color: colors.accent }]}>Back to scanner</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ) : currentScan ? (
            <View style={styles.resultPage}>
              <Pressable onPress={startAnotherScan} style={styles.backLink}>
                <Text style={[styles.backLinkText, { color: colors.accent }]}>‹  Back to scanner</Text>
              </Pressable>
              <Text style={[styles.pageTitle, { color: colors.text }]}>Your valuation</Text>
              <Text style={[styles.pageDescription, { color: colors.muted }]}>
                A confident starting point for your next move.
              </Text>
              <View style={[styles.resultLayout, isWide && styles.resultLayoutWide]}>
                {selectedImage ? (
                  <Image
                    accessibilityLabel={`Photo of ${currentScan.itemName}`}
                    source={{ uri: selectedImage }}
                    style={[styles.resultPhoto, isWide && { width: '42%', height: 430 }]}
                    resizeMode="cover"
                  />
                ) : null}
                <Animated.View
                  style={[
                    styles.resultCard,
                    { backgroundColor: colors.surface, borderColor: colors.border },
                    {
                      opacity: resultMotion,
                      transform: [
                        {
                          translateY: resultMotion.interpolate({
                            inputRange: [0, 1],
                            outputRange: [16, 0],
                          }),
                        },
                        {
                          scale: resultMotion.interpolate({
                            inputRange: [0, 1],
                            outputRange: [0.98, 1],
                          }),
                        },
                      ],
                    },
                  ]}
                >
                  <View style={styles.resultCardTop}>
                    <Text style={[styles.eyebrow, { color: colors.muted }]}>ESTIMATED USED / RESALE</Text>
                    <Text style={[styles.priceRange, { color: colors.text }]}>
                      {displayPrice(currentScan.minPrice, currentScan.currency)} –{' '}
                      {displayPrice(currentScan.maxPrice, currentScan.currency)}
                    </Text>
                    <View style={styles.newRetailCard}>
                      <View>
                        <Text style={[styles.eyebrow, { color: colors.muted }]}>BRAND-NEW RETAIL ESTIMATE</Text>
                        <Text style={[styles.newRetailPrice, { color: colors.accent }]}>
                          {currentScan.newRetailPrice === undefined
                            ? 'Unavailable for this saved scan'
                            : displayPrice(currentScan.newRetailPrice, currentScan.currency)}
                        </Text>
                      </View>
                      <View style={styles.valueScore}>
                        <Text style={styles.valueScoreNumber}>{estimatedValueScore ?? '—'}</Text>
                        <Text style={styles.valueScoreLabel}>
                          {estimatedValueScore === null ? 'SCORE' : 'VALUE'}
                        </Text>
                      </View>
                    </View>
                    {ratesMessage ? (
                      <Text style={[styles.inlineNote, { color: colors.muted }]}>{ratesMessage}</Text>
                    ) : null}
                    <View style={styles.itemHeading}>
                      <Text style={[styles.itemName, { color: colors.text }]}>{currentScan.itemName}</Text>
                      <Text style={[styles.conditionBadge, { backgroundColor: colors.badge, color: colors.accent }]}>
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
                  <Text style={[styles.disclaimer, { color: colors.muted }]}>{AI_VALUATION_DISCLAIMER}</Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={startAnotherScan}
                    style={[styles.primaryButton, { backgroundColor: colors.accent }]}
                  >
                    <Text style={styles.primaryButtonText}>Scan Another Item</Text>
                  </Pressable>
                </Animated.View>
              </View>
            </View>
          ) : activeScreen === 'history' ? (
            <View style={styles.historyScreen}>
              <View style={styles.historyScreenHeading}>
                <View>
                  <Text style={[styles.kicker, { color: colors.accent }]}>YOUR COLLECTION</Text>
                  <Text style={[styles.pageTitle, { color: colors.text }]}>Scan history</Text>
                  <Text style={[styles.pageDescription, { color: colors.muted }]}>
                    Every estimate, saved on this device.
                  </Text>
                </View>
                <Text style={[styles.historyScreenCount, { color: colors.accent }]}>{history.length}</Text>
              </View>
              {historyMessage ? (
                <Text style={[styles.historyMessage, { color: colors.danger }]}>{historyMessage}</Text>
              ) : null}
              {!isPro && history.length > FREE_HISTORY_LIMIT ? (
                <View style={[styles.historyUpgrade, { backgroundColor: colors.accentSoft }]}>
                  <Text style={[styles.bodyText, { color: colors.text }]}>
                    Showing your latest {FREE_HISTORY_LIMIT} scans. Worthly Pro unlocks your full history.
                  </Text>
                  <Pressable accessibilityRole="button" onPress={() => void requireProAccess()}>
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
                      style={[styles.historyItem, styles.historyGlassCard, { backgroundColor: colors.surface, borderColor: colors.border }]}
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
                        <Text style={[styles.historyItemMeta, { color: colors.muted }]}>
                          Used {displayPrice(scan.minPrice, scan.currency)}–{displayPrice(scan.maxPrice, scan.currency)}
                          {scan.newRetailPrice !== undefined
                            ? ` · New ${displayPrice(scan.newRetailPrice, scan.currency)}`
                            : ''}
                        </Text>
                      </View>
                      <Text style={[styles.historyArrow, { color: colors.accent }]}>›</Text>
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
              <Pressable
                accessibilityRole="button"
                onPress={startAnotherScan}
                style={[styles.primaryButton, { backgroundColor: colors.accent }]}
              >
                <Text style={styles.primaryButtonText}>Back to Scanner</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.scannerHome}>
              <View style={[styles.scanQuotaCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                <View style={styles.scanQuotaCopy}>
                  <Text style={[styles.scanQuotaTitle, { color: colors.text }]}>
                    {isPro ? 'Worthly Pro · Unlimited' : `${scansRemaining} of ${FREE_SCANS_PER_DAY} free scans left today`}
                  </Text>
                  <View style={styles.scanProgressTrack}>
                    <View style={[styles.scanProgressFill, { width: `${isPro ? 100 : ((FREE_SCANS_PER_DAY - scansRemaining) / FREE_SCANS_PER_DAY) * 100}%` }]} />
                  </View>
                </View>
                {!isPro ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void presentRevenueCatPaywall()}
                    style={styles.upgradePill}
                  >
                    <Text style={styles.upgradeButtonText}>PRO ↗</Text>
                  </Pressable>
                ) : null}
              </View>
              {!isPro && scansRemaining === 0 ? (
                <Text style={[styles.inlineNote, { color: colors.muted }]}>
                  {FREE_SCAN_LIMIT_MESSAGE}
                </Text>
              ) : null}
              {__DEV__ && !isPro && scansRemaining === 0 ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void resetDailyScanUsageForTesting()}
                  style={[styles.settingsAction, { borderColor: colors.border, marginTop: 8 }]}
                >
                  <Text style={[styles.settingsActionText, { color: colors.accent }]}>
                    Developer test: Reset today&apos;s free scans
                  </Text>
                </Pressable>
              ) : null}
              {!isPro && scansRemaining === 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: true }}
                  disabled
                  style={[styles.adPlaceholder, { borderColor: colors.border }]}
                >
                  <Text style={styles.adPlaceholderIcon}>▶</Text>
                  <Text style={[styles.adPlaceholderText, { color: colors.muted }]}>
                    Watch Short Ad for +1 Free Scan (Coming Soon)
                  </Text>
                </Pressable>
              ) : null}
              {usageMessage ? <Text style={[styles.inlineError, { color: colors.danger }]}>{usageMessage}</Text> : null}
              {ratesMessage ? (
                <Text style={[styles.inlineNote, { color: colors.muted }]}>{ratesMessage}</Text>
              ) : ratesUpdatedAt ? (
                <Text style={[styles.inlineNote, { color: colors.muted }]}>
                  Indicative rates · updated {ratesUpdatedAt}
                </Text>
              ) : null}
              <Text style={styles.demoEyebrow}>FROM PHOTO TO VALUE</Text>
              <View
                accessible
                accessibilityLabel={`Sample scan preview: ${showcaseItem.title}, price ${showcasePrice}.`}
                style={styles.demoStage}
              >
                <View style={styles.demoGlow} />
                <View style={styles.demoFrame}>
                  {showcasePlaybackError ? (
                    <View style={styles.demoVideoError}>
                      <Text style={styles.demoVideoErrorText}>Preview unavailable</Text>
                    </View>
                  ) : (
                    <VideoView
                      contentFit="contain"
                      nativeControls={false}
                      onLayout={() => showcasePlayer.play()}
                      player={showcasePlayer}
                      style={StyleSheet.absoluteFill}
                      surfaceType="textureView"
                    />
                  )}
                  <View style={[styles.viewfinderCorner, styles.cornerTopLeft]} />
                  <View style={[styles.viewfinderCorner, styles.cornerTopRight]} />
                  <View style={[styles.viewfinderCorner, styles.cornerBottomLeft]} />
                  <View style={[styles.viewfinderCorner, styles.cornerBottomRight]} />
                  <Animated.View
                    pointerEvents="none"
                    style={[
                      styles.demoBeamTrack,
                      {
                        transform: [
                          {
                            translateY: demoScanProgress.interpolate({
                              inputRange: [0, 1],
                              outputRange: [-145, 145],
                            }),
                          },
                        ],
                      },
                    ]}
                  >
                    <View style={styles.demoBeam} />
                  </Animated.View>
                </View>
                <Animated.View
                  style={[
                    styles.demoValueColumn,
                    {
                      transform: [
                        {
                          translateY: demoScanProgress.interpolate({
                            inputRange: [0, 0.7, 1],
                            outputRange: [4, -2, 0],
                          }),
                        },
                      ],
                    },
                  ]}
                >
                  <View style={styles.demoIdentify}>
                    <View style={styles.liveDot} />
                    <Text style={styles.demoIdentifyText}>SAMPLE SCAN</Text>
                  </View>
                  <View style={styles.demoValueCard}>
                    <Text style={styles.demoPriceLabel}>PRICE REFERENCE</Text>
                    <Text numberOfLines={2} style={styles.demoProductName}>
                      {showcaseItem.title}
                    </Text>
                    <Text adjustsFontSizeToFit minimumFontScale={0.75} numberOfLines={1} style={styles.demoPrice}>
                      {showcasePrice}
                    </Text>
                  </View>
                </Animated.View>
              </View>
              <View style={styles.categoryRow}>
                {['Electronics', 'Sneakers', 'Watches', 'Collectibles'].map((category, index) => (
                  <Animated.View
                    key={category}
                    style={[
                      styles.categoryPill,
                      index === 0 && styles.categoryPillActive,
                      {
                        transform: [
                          {
                            translateY: welcomeMotion.interpolate({
                              inputRange: [0, 1],
                              outputRange: [index % 2 === 0 ? 2 : -2, index % 2 === 0 ? -2 : 2],
                            }),
                          },
                        ],
                      },
                    ]}
                  >
                    <Text style={[styles.categoryText, index === 0 && styles.categoryTextActive]}>{category}</Text>
                  </Animated.View>
                ))}
              </View>
              {errorMessage ? (
                <View style={[styles.messageCard, { backgroundColor: colors.dangerSoft }]}>
                  <Text style={[styles.messageText, { color: colors.danger }]}>{errorMessage}</Text>
                </View>
              ) : null}
              <View style={styles.actionDock}>
                <Pressable
                  accessibilityRole="button"
                  disabled={isAnalyzing || !storageReady || (!isPro && Boolean(usageMessage))}
                  onPress={() => void chooseImage('camera')}
                  style={({ pressed }) => [
                    styles.shutterButton,
                    (isAnalyzing || !storageReady || (!isPro && Boolean(usageMessage))) && styles.disabled,
                    pressed && styles.shutterPressed,
                  ]}
                >
                  <View style={styles.shutterInner}>
                    <Text style={styles.shutterIcon}>⌾</Text>
                  </View>
                </Pressable>
                <Text style={styles.shutterLabel}>TAP TO SCAN</Text>
                <Pressable
                  accessibilityRole="button"
                  disabled={isAnalyzing || !storageReady || (!isPro && Boolean(usageMessage))}
                  onPress={() => void chooseImage('library')}
                  style={({ pressed }) => [styles.uploadPill, pressed && styles.uploadPressed]}
                >
                  <Text style={styles.uploadIcon}>↑</Text>
                  <Text style={styles.uploadText}>Upload a photo</Text>
                </Pressable>
              </View>
              <Text style={[styles.footerNote, { color: colors.muted }]}>
                Photos and scan history stay on this device.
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

              <Text style={[styles.settingsLabel, { color: colors.text }]}>Your Worthly experience</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setSettingsVisible(false);
                  setWelcomeVisible(true);
                }}
                style={[styles.settingsAction, { borderColor: colors.border }]}
              >
                <Text style={[styles.settingsActionText, { color: colors.text }]}>Replay Intro</Text>
                <Text style={[styles.settingsChevron, { color: colors.muted }]}>↻</Text>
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

              <Text style={[styles.settingsLabel, { color: colors.text }]}>AI valuation disclaimer</Text>
              <Text style={[styles.bodyText, { color: colors.muted }]}>{AI_VALUATION_DISCLAIMER}</Text>
              <Text style={[styles.settingsLabel, { color: colors.text }]}>Free plan</Text>
              <Text style={[styles.bodyText, { color: colors.muted }]}>
                The free plan includes 3 scans per day. Worthly Pro offers unlimited daily scans.
              </Text>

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
        animationType="fade"
        onRequestClose={() => void dismissWelcome()}
        transparent
        visible={welcomeVisible}
      >
        <View style={styles.welcomeBackdrop}>
          <View style={styles.welcomeOrbLarge} />
          <View style={styles.welcomeCard}>
            <Animated.View
              style={[
                styles.welcomeProductCard,
                {
                  transform: [
                    {
                      translateY: welcomeMotion.interpolate({
                        inputRange: [0, 1],
                        outputRange: [5, -9],
                      }),
                    },
                    {
                      rotate: welcomeMotion.interpolate({
                        inputRange: [0, 1],
                        outputRange: ['-4deg', '3deg'],
                      }),
                    },
                  ],
                },
              ]}
            >
              <View style={styles.welcomeProductIcon}><Text style={styles.welcomeProductGlyph}>⌚</Text></View>
              <View style={styles.welcomeCardLines}>
                <View style={styles.welcomeCardLineWide} />
                <View style={styles.welcomeCardLineShort} />
              </View>
              <View style={styles.welcomePriceTag}><Text style={styles.welcomePriceText}>$249</Text></View>
            </Animated.View>
            <Animated.View
              style={[
                styles.welcomeFloatingBadge,
                {
                  transform: [
                    {
                      translateY: welcomeMotion.interpolate({
                        inputRange: [0, 1],
                        outputRange: [0, 10],
                      }),
                    },
                  ],
                },
              ]}
            >
              <Text style={styles.welcomeBadgeSpark}>✦</Text>
              <Text style={styles.welcomeBadgeText}>RETAIL + RESALE</Text>
            </Animated.View>
            <Animated.Text
              style={[
                styles.welcomeEyebrow,
                {
                  opacity: welcomeMotion.interpolate({
                    inputRange: [0, 0.35, 1],
                    outputRange: [0.72, 1, 1],
                  }),
                },
              ]}
            >
              MEET YOUR PERSONAL VALUE SCANNER
            </Animated.Text>
            <Animated.Text
              style={[
                styles.welcomeTitle,
                {
                  opacity: welcomeMotion.interpolate({
                    inputRange: [0, 0.35, 1],
                    outputRange: [0.8, 1, 1],
                  }),
                  transform: [
                    {
                      translateY: welcomeMotion.interpolate({
                        inputRange: [0, 0.35, 1],
                        outputRange: [8, 0, 0],
                      }),
                    },
                  ],
                },
              ]}
            >
              Snap a picture.{'\n'}See what it’s worth.
            </Animated.Text>
            <Text style={styles.welcomeDescription}>
              Snap a picture of any product — AI reveals what it’s worth, brand new and used.
            </Text>
            <Animated.View
              style={[
                styles.welcomeButtonSpring,
                {
                  transform: [{ scale: welcomeCtaScale }],
                },
              ]}
            >
              <Pressable
                accessibilityRole="button"
                onPress={() => void dismissWelcome()}
                onPressIn={() =>
                  Animated.spring(welcomeCtaScale, {
                    toValue: 0.97,
                    speed: 28,
                    bounciness: 7,
                    useNativeDriver: true,
                  }).start()
                }
                onPressOut={() =>
                  Animated.spring(welcomeCtaScale, {
                    toValue: 1,
                    speed: 22,
                    bounciness: 8,
                    useNativeDriver: true,
                  }).start()
                }
                style={styles.welcomeButton}
              >
                <Text style={styles.welcomeButtonText}>Start Scanning</Text>
                <Text style={styles.welcomeButtonArrow}>→</Text>
              </Pressable>
            </Animated.View>
            <Text style={styles.welcomeFootnote}>YOUR SCANS. YOUR DEVICE. YOUR NEXT SMART MOVE.</Text>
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

    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scrollContent: { flexGrow: 1, paddingBottom: 32 },
  page: { width: '100%', maxWidth: 760, alignSelf: 'center', paddingHorizontal: 20 },
  glassBar: { backgroundColor: 'rgba(18,38,29,0.92)', borderRadius: 22, paddingHorizontal: 14, marginTop: 10 },
  topBar: {
    minHeight: 78,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
  },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandMark: { width: 40, height: 40, borderRadius: 14, alignItems: 'center', justifyContent: 'center', shadowColor: '#10B981', shadowOpacity: 0.45, shadowRadius: 12 },
  brandMarkText: { color: '#FFFFFF', fontSize: 21, fontWeight: '800' },
  brandName: { fontSize: 18, fontWeight: '800', letterSpacing: -0.5 },
  brandSubtitle: { fontSize: 9, marginTop: 2, letterSpacing: 1.4, fontWeight: '800' },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  headerButton: {
    minHeight: 40,
    borderWidth: 1,
    borderRadius: 20,
    paddingHorizontal: 11,
    justifyContent: 'center',
  },
  headerPill: { minHeight: 38 },
  headerButtonText: { fontSize: 12, fontWeight: '700' },
  settingsButton: {
    width: 38,
    height: 38,
    borderWidth: 1,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingsButtonText: { fontSize: 19, fontWeight: '700' },
  historyBadge: { position: 'absolute', top: -5, right: -5, minWidth: 17, height: 17, borderRadius: 9, paddingHorizontal: 3, backgroundColor: '#10B981', alignItems: 'center', justifyContent: 'center' },
  historyBadgeText: { color: '#062015', fontSize: 9, fontWeight: '900' },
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
  scannerHome: { paddingTop: 18, paddingBottom: 22 },
  scanProgressTrack: { height: 4, marginTop: 10, borderRadius: 4, backgroundColor: '#244234', overflow: 'hidden' },
  scanProgressFill: { height: '100%', minWidth: 6, borderRadius: 4, backgroundColor: '#10B981' },
  upgradePill: { backgroundColor: '#0F3928', paddingVertical: 10, paddingHorizontal: 13, borderRadius: 20, borderWidth: 1, borderColor: '#176844' },
  demoEyebrow: { color: '#73B392', fontSize: 9, fontWeight: '900', letterSpacing: 1.8, textAlign: 'center', marginTop: 18 },
  demoStage: { width: '100%', height: 360, marginTop: 1, marginBottom: 4, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 12, overflow: 'visible' },
  demoGlow: { position: 'absolute', width: 280, height: 280, borderRadius: 140, backgroundColor: 'rgba(16,185,129,0.06)' },
  demoFrame: { width: '56%', maxWidth: 224, height: 330, borderRadius: 26, backgroundColor: '#0B1A13', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#1C4E37', overflow: 'hidden' },
  demoVideoError: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0B1A13' },
  demoVideoErrorText: { color: '#9BB8A8', fontSize: 11, fontWeight: '700' },
  viewfinderCorner: { position: 'absolute', width: 28, height: 28, borderColor: '#34D399' },
  cornerTopLeft: { top: -1, left: -1, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 13 },
  cornerTopRight: { top: -1, right: -1, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 13 },
  cornerBottomLeft: { bottom: -1, left: -1, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 13 },
  cornerBottomRight: { bottom: -1, right: -1, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 13 },
  demoBeamTrack: { position: 'absolute', left: 10, right: 10, top: 164, height: 1, zIndex: 2 },
  demoBeam: { height: 2, backgroundColor: '#63FFC1', shadowColor: '#10B981', shadowOpacity: 0.95, shadowRadius: 12, elevation: 5 },
  demoValueColumn: { width: '39%', maxWidth: 180, gap: 12, justifyContent: 'center' },
  demoIdentify: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 15, backgroundColor: '#12261D', borderWidth: 1, borderColor: '#254A38' },
  demoIdentifyText: { color: '#D5F6E4', fontSize: 8, fontWeight: '900', letterSpacing: 0.7 },
  demoValueCard: { width: '100%', minHeight: 116, justifyContent: 'center', paddingHorizontal: 12, paddingVertical: 12, borderRadius: 15, backgroundColor: '#12261D', borderWidth: 1, borderColor: '#286546', shadowColor: '#10B981', shadowOpacity: 0.18, shadowRadius: 12, elevation: 4 },
  demoPriceLabel: { color: '#87B59A', fontSize: 8, fontWeight: '900', letterSpacing: 0.8, marginBottom: 7 },
  demoProductName: { color: '#D5F6E4', fontSize: 12, fontWeight: '700', marginBottom: 7 },
  demoPrice: { color: '#E8FFF1', fontSize: 15, fontWeight: '900' },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#10B981' },
  categoryRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 8, marginBottom: 22 },
  categoryPill: { borderWidth: 1, borderColor: '#244234', backgroundColor: '#0B1A13', borderRadius: 18, paddingHorizontal: 11, paddingVertical: 8 },
  categoryPillActive: { backgroundColor: '#103A29', borderColor: '#176844' },
  categoryText: { color: '#8EAA9A', fontSize: 10, fontWeight: '700' },
  categoryTextActive: { color: '#8FF0C1' },
  actionDock: { alignItems: 'center', paddingTop: 4 },
  shutterButton: { width: 104, height: 104, borderRadius: 52, borderWidth: 2, borderColor: '#34D399', alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(16,185,129,0.14)', shadowColor: '#10B981', shadowOpacity: 0.5, shadowRadius: 24, elevation: 8 },
  shutterInner: { width: 78, height: 78, borderRadius: 39, backgroundColor: '#10B981', alignItems: 'center', justifyContent: 'center' },
  shutterIcon: { color: '#042014', fontSize: 42, fontWeight: '500', lineHeight: 50 },
  shutterPressed: { transform: [{ scale: 0.94 }], opacity: 0.88 },
  shutterLabel: { color: '#73B392', fontSize: 9, fontWeight: '900', letterSpacing: 2, marginTop: 13 },
  uploadPill: { minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 18, borderRadius: 24, marginTop: 17, borderWidth: 1, borderColor: '#2A4C3A', backgroundColor: '#12261D' },
  uploadPressed: { backgroundColor: '#193629' },
  uploadIcon: { color: '#34D399', fontSize: 20, fontWeight: '800' },
  uploadText: { color: '#D7F3E4', fontSize: 12, fontWeight: '700' },
  scanningScreen: { flex: 1, alignItems: 'center', paddingTop: 35, paddingBottom: 32 },
  scanningHeading: { width: '100%', marginBottom: 24 },
  scanTitle: { fontSize: 32, lineHeight: 38 },
  scanImageFrame: { width: '100%', maxWidth: 370, height: 350, borderRadius: 28, overflow: 'hidden', backgroundColor: '#0B1A13', borderWidth: 1, borderColor: '#1C4E37', alignItems: 'center', justifyContent: 'center' },
  scanPreview: { width: '100%', height: '100%', position: 'absolute' },
  scanRingOuter: { position: 'absolute', width: 280, height: 280, borderRadius: 140, borderWidth: 1, borderColor: 'rgba(52,211,153,0.42)' },
  scanRingInner: { position: 'absolute', width: 210, height: 210, borderRadius: 105, borderWidth: 1, borderColor: 'rgba(52,211,153,0.24)' },
  scanLaser: { position: 'absolute', left: 18, right: 18, height: 2, backgroundColor: '#34D399', shadowColor: '#34D399', shadowOpacity: 0.9, shadowRadius: 12, elevation: 5 },
  scanCorner: { position: 'absolute', width: 31, height: 31, borderColor: '#34D399', zIndex: 2 },
  scanCornerTopLeft: { top: 14, left: 14, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 14 },
  scanCornerTopRight: { top: 14, right: 14, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 14 },
  scanCornerBottomLeft: { bottom: 14, left: 14, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 14 },
  scanCornerBottomRight: { bottom: 14, right: 14, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 14 },
  scanStatusList: { width: '100%', maxWidth: 370, gap: 16, marginTop: 26 },
  scanStatusRow: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  scanStatusDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#345343' },
  scanStatusDotActive: { backgroundColor: '#34D399', shadowColor: '#10B981', shadowOpacity: 0.8, shadowRadius: 6 },
  scanStatusText: { flex: 1, fontSize: 13, fontWeight: '600' },
  scanStatusCheck: { color: '#34D399', fontSize: 13, fontWeight: '900' },
  resultPhoto: { width: '100%', height: 260, borderRadius: 22, backgroundColor: '#0B1A13' },
  newRetailCard: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: 14, borderRadius: 16, borderWidth: 1, borderColor: '#24513A', backgroundColor: '#0B1A13', marginTop: 4 },
  newRetailPrice: { fontSize: 22, fontWeight: '900', marginTop: 5 },
  valueScore: { width: 63, height: 63, borderRadius: 32, borderWidth: 3, borderColor: '#10B981', alignItems: 'center', justifyContent: 'center', backgroundColor: '#103A29' },
  valueScoreNumber: { color: '#D9FFEA', fontSize: 18, lineHeight: 20, fontWeight: '900' },
  valueScoreLabel: { color: '#86CFA8', fontSize: 6, letterSpacing: 1, fontWeight: '900', marginTop: 2 },
  historyScreen: { paddingTop: 34, paddingBottom: 24 },
  historyScreenHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 23 },
  historyScreenCount: { fontSize: 38, fontWeight: '900' },
  historyGlassCard: { minHeight: 86, borderRadius: 19, padding: 12 },
  welcomeBackdrop: { flex: 1, backgroundColor: '#060D0A', alignItems: 'center', justifyContent: 'center', padding: 22, overflow: 'hidden' },
  welcomeOrbLarge: { position: 'absolute', width: 340, height: 340, borderRadius: 170, top: '9%', right: -140, backgroundColor: 'rgba(16,185,129,0.08)' },
  welcomeCard: { width: '100%', maxWidth: 460, alignItems: 'center', paddingVertical: 18 },
  welcomeProductCard: { width: 238, height: 155, borderRadius: 24, borderWidth: 1, borderColor: '#286044', backgroundColor: '#12261D', padding: 18, flexDirection: 'row', alignItems: 'center', gap: 12, shadowColor: '#10B981', shadowOpacity: 0.23, shadowRadius: 24, elevation: 7 },
  welcomeProductIcon: { width: 55, height: 65, borderRadius: 16, backgroundColor: '#0B3928', alignItems: 'center', justifyContent: 'center' },
  welcomeProductGlyph: { color: '#77EAB3', fontSize: 30 },
  welcomeCardLines: { flex: 1, gap: 9 },
  welcomeCardLineWide: { width: '88%', height: 8, borderRadius: 5, backgroundColor: '#386049' },
  welcomeCardLineShort: { width: '56%', height: 6, borderRadius: 5, backgroundColor: '#264A37' },
  welcomePriceTag: { position: 'absolute', right: 14, bottom: 12, backgroundColor: '#10B981', borderRadius: 9, paddingHorizontal: 10, paddingVertical: 6 },
  welcomePriceText: { color: '#042014', fontSize: 12, fontWeight: '900' },
  welcomeFloatingBadge: { flexDirection: 'row', gap: 8, alignItems: 'center', borderWidth: 1, borderColor: '#24513A', backgroundColor: '#0F281C', paddingHorizontal: 14, paddingVertical: 9, borderRadius: 20, marginTop: -6, marginBottom: 40 },
  welcomeBadgeSpark: { color: '#34D399', fontSize: 14 },
  welcomeBadgeText: { color: '#B9EBD0', fontSize: 9, fontWeight: '800', letterSpacing: 1 },
  welcomeEyebrow: { color: '#59C995', fontSize: 9, fontWeight: '900', letterSpacing: 2, textAlign: 'center', marginBottom: 13 },
  welcomeTitle: { color: '#F2FFF8', fontSize: 34, lineHeight: 40, letterSpacing: -1.3, fontWeight: '900', textAlign: 'center' },
  welcomeDescription: { color: '#A5C4B2', fontSize: 14, lineHeight: 22, textAlign: 'center', marginTop: 13, maxWidth: 320 },
  welcomeButton: { width: '100%', maxWidth: 310, minHeight: 56, borderRadius: 18, backgroundColor: '#10B981', marginTop: 29, paddingHorizontal: 20, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', shadowColor: '#10B981', shadowOpacity: 0.38, shadowRadius: 18, elevation: 6 },
  welcomeButtonSpring: { width: '100%', maxWidth: 310 },
  welcomeButtonText: { color: '#042014', fontSize: 15, fontWeight: '900' },
  welcomeButtonArrow: { position: 'absolute', right: 20, color: '#042014', fontSize: 22, fontWeight: '800' },
  welcomeFootnote: { color: '#60816E', fontSize: 8, letterSpacing: 1.2, fontWeight: '800', marginTop: 20, textAlign: 'center' },
  adPlaceholder: { minHeight: 46, marginTop: 10, borderWidth: 1, borderRadius: 13, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, opacity: 0.7 },
  adPlaceholderIcon: { color: '#69A987', fontSize: 12 },
  adPlaceholderText: { fontSize: 11, fontWeight: '700', textAlign: 'center' },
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
  secondaryButton: {
    minHeight: 48,
    borderWidth: 1,
    borderRadius: 14,
    marginTop: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
