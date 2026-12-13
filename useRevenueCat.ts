import { useCallback, useEffect, useState } from 'react';
import { AppState, Platform } from 'react-native';
import Purchases, { LOG_LEVEL } from 'react-native-purchases';
import type {
  CustomerInfo,
  PurchasesOffering,
  PurchasesPackage,
} from 'react-native-purchases';

export const WORTHLY_PRO_ENTITLEMENT = 'worthly_pro';

const GOOGLE_PLAY_API_KEY_FALLBACK = 'goog_PcyWKsAkBSvMAfwakbtDIllqSsm';

function getApiKey(): string | undefined {
  if (__DEV__) return process.env.EXPO_PUBLIC_REVENUECAT_TEST_API_KEY;
  if (Platform.OS === 'android') {
    return (
      process.env.EXPO_PUBLIC_REVENUECAT_GOOGLE_API_KEY ||
      GOOGLE_PLAY_API_KEY_FALLBACK
    );
  }
  if (Platform.OS === 'ios') return process.env.EXPO_PUBLIC_REVENUECAT_IOS_API_KEY;
  if (Platform.OS === 'web') return process.env.EXPO_PUBLIC_REVENUECAT_WEB_API_KEY;
  return undefined;
}

const apiKey = getApiKey();
const missingKeyMessage = __DEV__
  ? 'Add EXPO_PUBLIC_REVENUECAT_TEST_API_KEY to .env and restart Expo.'
  : `Add the ${Platform.OS} RevenueCat public SDK key to the build environment.`;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected RevenueCat error occurred.';
}

export function useRevenueCat() {
  const [customerInfo, setCustomerInfo] = useState<CustomerInfo | null>(null);
  const [offering, setOffering] = useState<PurchasesOffering | null>(null);
  const [isConfigured, setIsConfigured] = useState(false);
  const [isLoading, setIsLoading] = useState(Boolean(apiKey));
  const [error, setError] = useState<string | null>(apiKey ? null : missingKeyMessage);

  useEffect(() => {
    const configuredApiKey = apiKey ?? '';
    if (!configuredApiKey) return undefined;
    let isMounted = true;
    let customerInfoListener: ((info: CustomerInfo) => void) | null = null;
    let appStateSubscription: ReturnType<typeof AppState.addEventListener> | null = null;

    async function initialize() {
      try {
        if (configuredApiKey.startsWith('test_') && !__DEV__) {
          throw new Error('RevenueCat Test Store keys cannot be used in release builds.');
        }
        await Purchases.setLogLevel(__DEV__ ? LOG_LEVEL.DEBUG : LOG_LEVEL.WARN);
        if (!(await Purchases.isConfigured())) {
          Purchases.configure({ apiKey: configuredApiKey });
        }
        if (!isMounted) return;
        setIsConfigured(true);

        customerInfoListener = (updatedInfo) => {
          if (isMounted) setCustomerInfo(updatedInfo);
        };
        Purchases.addCustomerInfoUpdateListener(customerInfoListener);

        appStateSubscription = AppState.addEventListener('change', (state) => {
          if (state !== 'active') return;
          void Purchases.getCustomerInfo()
            .then((updatedInfo) => {
              if (isMounted) setCustomerInfo(updatedInfo);
            })
            .catch((refreshError: unknown) => {
              if (isMounted) setError(`Could not refresh subscription status: ${getErrorMessage(refreshError)}`);
            });
        });

        const [customerResult, offeringsResult] = await Promise.allSettled([
          Purchases.getCustomerInfo(),
          Purchases.getOfferings(),
        ]);
        if (!isMounted) return;

        const loadErrors: string[] = [];
        if (customerResult.status === 'fulfilled') {
          setCustomerInfo(customerResult.value);
        } else {
          loadErrors.push(`Customer info: ${getErrorMessage(customerResult.reason)}`);
        }
        if (offeringsResult.status === 'fulfilled') {
          setOffering(offeringsResult.value.current);
          if (!offeringsResult.value.current) {
            loadErrors.push('No current RevenueCat offering is configured.');
          }
        } else {
          loadErrors.push(`Offerings: ${getErrorMessage(offeringsResult.reason)}`);
        }
        setError(loadErrors.length ? loadErrors.join(' ') : null);
      } catch (initializationError) {
        if (isMounted) setError(`RevenueCat could not initialize: ${getErrorMessage(initializationError)}`);
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }

    void initialize();

    return () => {
      isMounted = false;
      if (customerInfoListener) {
        Purchases.removeCustomerInfoUpdateListener(customerInfoListener);
      }
      appStateSubscription?.remove();
    };
  }, []);

  const refreshCustomerInfo = useCallback(async () => {
    if (!isConfigured) throw new Error(error ?? 'RevenueCat is not configured.');
    const updatedInfo = await Purchases.getCustomerInfo();
    setCustomerInfo(updatedInfo);
    return updatedInfo;
  }, [error, isConfigured]);

  const refreshOfferings = useCallback(async () => {
    if (!isConfigured) throw new Error(error ?? 'RevenueCat is not configured.');
    const offerings = await Purchases.getOfferings();
    setOffering(offerings.current);
    setError(offerings.current ? null : 'No current RevenueCat offering is configured.');
    return offerings.current;
  }, [error, isConfigured]);

  const purchasePackage = useCallback(
    async (packageToPurchase: PurchasesPackage) => {
      if (!isConfigured) throw new Error(error ?? 'RevenueCat is not configured.');
      const { customerInfo: updatedInfo } = await Purchases.purchasePackage(packageToPurchase);
      setCustomerInfo(updatedInfo);
      return updatedInfo;
    },
    [error, isConfigured],
  );

  const restorePurchases = useCallback(async () => {
    if (!isConfigured) throw new Error(error ?? 'RevenueCat is not configured.');
    const updatedInfo = await Purchases.restorePurchases();
    setCustomerInfo(updatedInfo);
    return updatedInfo;
  }, [error, isConfigured]);

  return {
    customerInfo,
    offering,
    isConfigured,
    isLoading,
    error,
    refreshCustomerInfo,
    refreshOfferings,
    purchasePackage,
    restorePurchases,
  };
}
