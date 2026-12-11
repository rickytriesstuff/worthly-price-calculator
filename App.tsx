import AsyncStorage from '@react-native-async-storage/async-storage';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { StatusBar } from 'expo-status-bar';
import * as ImagePicker from 'expo-image-picker';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useColorScheme,
  useWindowDimensions,
  View,
} from 'react-native';

type Currency = 'KES' | 'USD';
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
const MAX_HISTORY = 10;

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

function formatPrice(value: number, currency: Currency): string {
  return new Intl.NumberFormat(currency === 'KES' ? 'en-KE' : 'en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: currency === 'KES' ? 0 : 2,
  }).format(value);
}

function imageDataUri(scan: ScanRecord): string {
  return `data:${scan.imageMimeType};base64,${scan.imageBase64}`;
}

export default function App() {
  const colorScheme = useColorScheme();
  const colors = palettes[colorScheme === 'dark' ? 'dark' : 'light'];
  const { width } = useWindowDimensions();
  const isWide = width >= 720;
  const [currency, setCurrency] = useState<Currency>('KES');
  const [history, setHistory] = useState<ScanRecord[]>([]);
  const [currentScan, setCurrentScan] = useState<ScanRecord | null>(null);
  const [selectedImage, setSelectedImage] = useState<string | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [historyMessage, setHistoryMessage] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;
    AsyncStorage.getItem(HISTORY_KEY)
      .then((storedHistory) => {
        if (!storedHistory || !isMounted) return;
        const parsed: unknown = JSON.parse(storedHistory);
        if (!Array.isArray(parsed)) {
          throw new Error('Saved scan history has an unexpected format.');
        }
        setHistory(parsed.slice(0, MAX_HISTORY) as ScanRecord[]);
      })
      .catch((error: unknown) => {
        if (!isMounted) return;
        setHistoryMessage(
          error instanceof Error
            ? `Couldn't load recent scans: ${error.message}`
            : 'Could not load recent scans from this device.',
        );
      });

    return () => {
      isMounted = false;
    };
  }, []);

  async function analyzeImage(
    base64: string,
    mimeType: string,
    selectedCurrency: Currency,
  ): Promise<Estimate> {
    const apiKey = process.env.EXPO_PUBLIC_GEMINI_API_KEY;
    if (!apiKey || apiKey === 'your_api_key_here') {
      throw new Error('Add your Gemini API key to the root .env file, then restart Expo.');
    }

    const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
      model: 'gemini-3.5-flash-lite',
      generationConfig: { responseMimeType: 'application/json' },
    });
    const prompt = `You are a practical secondhand-market pricing assistant. Identify the main item in the image and estimate a realistic current resale price range in ${selectedCurrency} for an ordinary local marketplace. Consider visible condition, typical age, demand, and comparable secondhand goods; do not claim certainty or invent exact listings. Return strictly valid JSON only, with exactly these keys and types: "itemName" (string), "condition" (one of "New", "Like New", "Good", "Fair"), "minPrice" (number), "maxPrice" (number), "currency" (exactly "${selectedCurrency}"), "valueFactors" (array of exactly 3 short bullet strings, without bullet characters), and "resellTips" (array of exactly 2 short tips). Prices must be non-negative numbers and maxPrice must be at least minPrice. Do not include markdown or any text outside the JSON.`;
    const response = await model.generateContent({
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            { inlineData: { mimeType, data: base64 } },
          ],
        },
      ],
    });
    const responseText = response.response.text();
    let result: unknown;
    try {
      result = JSON.parse(responseText);
    } catch {
      throw new Error('The AI returned an unreadable estimate. Please try another photo.');
    }
    if (!isEstimate(result, selectedCurrency)) {
      throw new Error('The AI estimate did not match the required format. Please try again.');
    }
    return result;
  }

  async function chooseImage(source: 'camera' | 'library') {
    setErrorMessage(null);
    setHistoryMessage(null);
    try {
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

      try {
        const estimate = await analyzeImage(asset.base64, mimeType, currency);
        const scan: ScanRecord = {
          ...estimate,
          id: `${Date.now()}`,
          scannedAt: new Date().toISOString(),
          imageBase64: asset.base64,
          imageMimeType: mimeType,
        };
        const updatedHistory = [scan, ...history].slice(0, MAX_HISTORY);
        setCurrentScan(scan);
        setHistory(updatedHistory);
        try {
          await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(updatedHistory));
        } catch (error) {
          setHistoryMessage(
            error instanceof Error
              ? `Estimate created, but it couldn't be saved to recent scans: ${error.message}`
              : 'Estimate created, but it could not be saved to recent scans.',
          );
        }
      } finally {
        setIsAnalyzing(false);
      }
    } catch (error) {
      setIsAnalyzing(false);
      setErrorMessage(
        error instanceof Error ? error.message : 'Something went wrong while analyzing this photo.',
      );
    }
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
            <View
              accessibilityRole="radiogroup"
              accessibilityLabel="Estimate currency"
              style={[styles.currencySwitch, { backgroundColor: colors.surface, borderColor: colors.border }]}
            >
              {(['KES', 'USD'] as const).map((option) => (
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ selected: currency === option }}
                  key={option}
                  onPress={() => setCurrency(option)}
                  style={[
                    styles.currencyOption,
                    currency === option && { backgroundColor: colors.accent },
                  ]}
                >
                  <Text
                    style={[
                      styles.currencyOptionText,
                      { color: currency === option ? '#FFFFFF' : colors.muted },
                    ]}
                  >
                    {option}
                  </Text>
                </Pressable>
              ))}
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
                      {formatPrice(currentScan.minPrice, currentScan.currency)} –{' '}
                      {formatPrice(currentScan.maxPrice, currentScan.currency)}
                    </Text>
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
                    Estimates are a guide; local demand and final sale prices can vary.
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

              <View style={[styles.actions, isWide && styles.actionsWide]}>
                <Pressable
                  accessibilityRole="button"
                  disabled={isAnalyzing}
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
                  disabled={isAnalyzing}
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
                    <Text style={[styles.historyCount, { color: colors.muted }]}>{history.length} of {MAX_HISTORY}</Text>
                  ) : null}
                </View>
                {historyMessage ? (
                  <Text style={[styles.historyMessage, { color: colors.danger }]}>{historyMessage}</Text>
                ) : null}
                {history.length > 0 ? (
                  <View style={styles.historyList}>
                    {history.map((scan) => (
                      <Pressable
                        accessibilityRole="button"
                        key={scan.id}
                        onPress={() => viewPastScan(scan)}
                        style={[styles.historyItem, { backgroundColor: colors.surface, borderColor: colors.border }]}
                      >
                        <Image
                          accessibilityLabel={`Photo of ${scan.itemName}`}
                          source={{ uri: imageDataUri(scan) }}
                          style={{
                            width: 52,
                            height: 52,
                            borderRadius: 11,
                            backgroundColor: '#E7ECE8',
                          }}
                        />
                        <View style={styles.historyItemCopy}>
                          <Text numberOfLines={1} style={[styles.historyItemName, { color: colors.text }]}>
                            {scan.itemName}
                          </Text>
                          <Text style={[styles.historyItemMeta, { color: colors.muted }]}>
                            {scan.condition} · {new Date(scan.scannedAt).toLocaleDateString()}
                          </Text>
                        </View>
                        <Text style={[styles.historyPrice, { color: colors.text }]}>
                          {formatPrice(scan.minPrice, scan.currency)}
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
              </View>
              <Text style={[styles.footerNote, { color: colors.muted }]}>
                Your photos and scan history stay on this device.
              </Text>
            </View>
          )}
        </View>
      </ScrollView>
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
  currencySwitch: {
    flexDirection: 'row',
    borderWidth: 1,
    borderRadius: 12,
    padding: 3,
    gap: 2,
  },
  currencyOption: { minWidth: 48, paddingVertical: 8, paddingHorizontal: 10, borderRadius: 9, alignItems: 'center' },
  currencyOptionText: { fontSize: 12, fontWeight: '700' },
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
  historyItemName: { fontSize: 14, fontWeight: '700' },
  historyItemMeta: { fontSize: 11 },
  historyPrice: { fontSize: 13, fontWeight: '700' },
  historyArrow: { fontSize: 22, paddingLeft: 2 },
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
});
