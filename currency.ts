export const CURRENCIES = [
  { code: 'USD', name: 'US Dollar' },
  { code: 'EUR', name: 'Euro' },
  { code: 'GBP', name: 'British Pound' },
  { code: 'KES', name: 'Kenyan Shilling' },
  { code: 'NGN', name: 'Nigerian Naira' },
  { code: 'ZAR', name: 'South African Rand' },
  { code: 'INR', name: 'Indian Rupee' },
  { code: 'CAD', name: 'Canadian Dollar' },
  { code: 'AUD', name: 'Australian Dollar' },
  { code: 'JPY', name: 'Japanese Yen' },
  { code: 'CNY', name: 'Chinese Yuan' },
  { code: 'AED', name: 'UAE Dirham' },
  { code: 'BRL', name: 'Brazilian Real' },
  { code: 'MXN', name: 'Mexican Peso' },
  { code: 'GHS', name: 'Ghanaian Cedi' },
  { code: 'UGX', name: 'Ugandan Shilling' },
  { code: 'TZS', name: 'Tanzanian Shilling' },
  { code: 'CHF', name: 'Swiss Franc' },
  { code: 'NZD', name: 'New Zealand Dollar' },
  { code: 'SGD', name: 'Singapore Dollar' },
  { code: 'HKD', name: 'Hong Kong Dollar' },
  { code: 'SAR', name: 'Saudi Riyal' },
  { code: 'PKR', name: 'Pakistani Rupee' },
  { code: 'BDT', name: 'Bangladeshi Taka' },
  { code: 'NPR', name: 'Nepalese Rupee' },
  { code: 'LKR', name: 'Sri Lankan Rupee' },
  { code: 'IDR', name: 'Indonesian Rupiah' },
  { code: 'PHP', name: 'Philippine Peso' },
  { code: 'THB', name: 'Thai Baht' },
  { code: 'KRW', name: 'South Korean Won' },
  { code: 'VND', name: 'Vietnamese Dong' },
  { code: 'EGP', name: 'Egyptian Pound' },
  { code: 'MAD', name: 'Moroccan Dirham' },
  { code: 'TRY', name: 'Turkish Lira' },
  { code: 'SEK', name: 'Swedish Krona' },
  { code: 'NOK', name: 'Norwegian Krone' },
  { code: 'DKK', name: 'Danish Krone' },
  { code: 'PLN', name: 'Polish Zloty' },
  { code: 'ARS', name: 'Argentine Peso' },
  { code: 'COP', name: 'Colombian Peso' },
  { code: 'XOF', name: 'West African CFA Franc' },
  { code: 'XAF', name: 'Central African CFA Franc' },
] as const;

export type Currency = (typeof CURRENCIES)[number]['code'];
export type CurrencyRates = Partial<Record<Currency, number>>;

export type RateSnapshot = {
  rates: CurrencyRates;
  updatedAt: string;
};

export function getCurrencySymbol(currency: Currency): string {
  const currencyPart = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
  })
    .formatToParts(0)
    .find((part) => part.type === 'currency');
  return currencyPart?.value ?? currency;
}

export function formatPrice(value: number, currency: Currency): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  }).format(value);
}

export function convertPrice(
  value: number,
  from: Currency,
  to: Currency,
  rates: CurrencyRates,
): number | null {
  const fromRate = rates[from];
  const toRate = rates[to];
  if (!fromRate || !toRate) return null;
  return (value / fromRate) * toRate;
}

export function parseRateSnapshot(value: unknown): RateSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.updatedAt !== 'string' || !candidate.rates || typeof candidate.rates !== 'object') {
    return null;
  }

  const sourceRates = candidate.rates as Record<string, unknown>;
  const rates: CurrencyRates = { USD: 1 };
  for (const { code } of CURRENCIES) {
    const rate = sourceRates[code];
    if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
      rates[code] = rate;
    }
  }
  if (Object.keys(rates).length < 2) return null;
  return { rates, updatedAt: candidate.updatedAt };
}

export async function fetchRateSnapshot(): Promise<RateSnapshot> {
  const response = await fetch('https://open.er-api.com/v6/latest/USD');
  if (!response.ok) {
    throw new Error(`Exchange-rate service returned ${response.status}.`);
  }
  const payload: unknown = await response.json();
  if (!payload || typeof payload !== 'object') {
    throw new Error('Exchange-rate service returned invalid data.');
  }
  const data = payload as Record<string, unknown>;
  if (data.result !== 'success' || data.base_code !== 'USD' || !data.rates || typeof data.rates !== 'object') {
    throw new Error('Exchange-rate service returned invalid USD rates.');
  }
  const rates = data.rates as Record<string, unknown>;
  const updatedAt =
    typeof data.time_last_update_utc === 'string'
      ? data.time_last_update_utc
      : new Date().toISOString();
  const snapshot = parseRateSnapshot({ rates, updatedAt });
  if (!snapshot) {
    throw new Error('Exchange-rate service did not return usable currency rates.');
  }
  return snapshot;
}
