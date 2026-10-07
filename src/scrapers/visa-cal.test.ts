import { SCRAPERS } from '../definitions';
import { exportTransactions, extendAsyncTimeout, getTestsConfig, maybeTestCompanyAPI } from '../tests/tests-utils';
import { LoginResults } from './base-scraper-with-browser';
import VisaCalScraper, { getBalanceAmount } from './visa-cal';

const COMPANY_ID = 'visaCal'; // TODO this property should be hard-coded in the provider
const testsConfig = getTestsConfig();

describe('VisaCal legacy scraper', () => {
  beforeAll(() => {
    extendAsyncTimeout(); // The default timeout is 5 seconds per async test, this function extends the timeout value
  });

  test('should expose login fields in scrapers constant', () => {
    expect(SCRAPERS.visaCal).toBeDefined();
    expect(SCRAPERS.visaCal.loginFields).toContain('username');
    expect(SCRAPERS.visaCal.loginFields).toContain('password');
  });

  maybeTestCompanyAPI(COMPANY_ID, config => config.companyAPI.invalidPassword)(
    'should fail on invalid user/password"',
    async () => {
      const options = {
        ...testsConfig.options,
        companyId: COMPANY_ID,
      };

      const scraper = new VisaCalScraper(options);

      const result = await scraper.scrape({ username: '971sddksmsl', password: '3f3ssdkSD3d' });

      expect(result).toBeDefined();
      expect(result.success).toBeFalsy();
      expect(result.errorType).toBe(LoginResults.InvalidPassword);
    },
  );

  maybeTestCompanyAPI(COMPANY_ID)('should scrape transactions"', async () => {
    const options = {
      ...testsConfig.options,
      companyId: COMPANY_ID,
    };

    const scraper = new VisaCalScraper(options);
    const result = await scraper.scrape(testsConfig.credentials.visaCal);
    expect(result).toBeDefined();
    const error = `${result.errorType || ''} ${result.errorMessage || ''}`.trim();
    expect(error).toBe('');
    expect(result.success).toBeTruthy();
    // uncomment to test multiple accounts
    // expect(result?.accounts?.length).toEqual(2)
    exportTransactions(COMPANY_ID, result.accounts || []);
  });
});

describe('VisaCal getBalanceAmount', () => {
  const frameLimitOnly = { frameLimitForCardAmount: 15500, fictiveMaxAccAmt: 5935.01 };

  test('prefers the card-level next total debit', () => {
    expect(getBalanceAmount({ nextTotalDebit: 120 }, { ...frameLimitOnly, nextTotalDebitForAccount: 300 })).toBe(120);
  });

  test('falls back to the account-level next total debit', () => {
    expect(getBalanceAmount(undefined, { ...frameLimitOnly, nextTotalDebitForAccount: 300 })).toBe(300);
  });

  test('derives credit used from the frame when no next total debit is reported', () => {
    expect(getBalanceAmount(undefined, frameLimitOnly)).toBeCloseTo(9564.99);
  });

  test('leaves the balance unset under visa-cal:skipFrameLimitBalanceFallback', () => {
    const options = { optInFeatures: ['visa-cal:skipFrameLimitBalanceFallback' as const] };

    expect(getBalanceAmount(undefined, frameLimitOnly, options)).toBeUndefined();
    // The flag only removes the fallback; the next-charge sources still answer.
    expect(getBalanceAmount({ nextTotalDebit: 120 }, frameLimitOnly, options)).toBe(120);
    expect(getBalanceAmount(undefined, { ...frameLimitOnly, nextTotalDebitForAccount: 300 }, options)).toBe(300);
  });
});
