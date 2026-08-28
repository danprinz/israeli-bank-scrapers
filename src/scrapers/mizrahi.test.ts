import MizrahiScraper, { getTransactionIdentifier, POST_LOGIN_TIMEOUT_MESSAGE, postLogin } from './mizrahi';
import { maybeTestCompanyAPI, extendAsyncTimeout, getTestsConfig, exportTransactions } from '../tests/tests-utils';
import { CompanyTypes, SCRAPERS } from '../definitions';
import { ISO_DATE_REGEX, SHEKEL_CURRENCY } from '../constants';
import { getDebug } from '../helpers/debug';
import { getKeyByValue, LoginResults } from './base-scraper-with-browser';
import { type TransactionsAccount } from '../transactions';
import debug from 'debug';
import { type ScraperOptions } from './interface';
import { type Page } from 'puppeteer';
import { getCurrentUrl } from '../helpers/navigation';
import { TimeoutError } from '../helpers/waiting';

debug.enable('israeli-bank-scrapers:mizrahi*');

const testDebug = getDebug('mizrahi-test');

const COMPANY_ID = 'mizrahi'; // TODO this property should be hard-coded in the provider
const testsConfig = getTestsConfig();

describe('Mizrahi scraper', () => {
  beforeAll(() => {
    extendAsyncTimeout(); // The default timeout is 5 seconds per async test, this function extends the timeout value
  });

  test('should expose login fields in scrapers constant', () => {
    expect(SCRAPERS.mizrahi).toBeDefined();
    expect(SCRAPERS.mizrahi.loginFields).toContain('username');
    expect(SCRAPERS.mizrahi.loginFields).toContain('password');
  });

  maybeTestCompanyAPI(COMPANY_ID, config => config.companyAPI.invalidPassword)(
    'should fail on invalid user/password',
    async () => {
      const options = {
        ...testsConfig.options,
        companyId: COMPANY_ID,
      };

      const scraper = new MizrahiScraper(options);

      const result = await scraper.scrape({ username: 'e10s12', password: '3f3ss3d' });

      expect(result).toBeDefined();
      expect(result.success).toBeFalsy();
      expect(result.errorType).toBe(LoginResults.InvalidPassword);
    },
  );

  maybeTestCompanyAPI(COMPANY_ID)('should scrape transactions', async () => {
    const options: ScraperOptions = {
      ...testsConfig.options,
      optInFeatures: [
        'mizrahi:pendingIfHasGenericDescription',
        'mizrahi:pendingIfHasGenericDescriptionWithDate',
        'mizrahi:pendingIfTodayTransaction',
        'mizrahi:foreignCurrencyAccounts',
      ],
      companyId: COMPANY_ID,
    };

    const scraper = new MizrahiScraper(options);
    const result = await scraper.scrape(testsConfig.credentials.mizrahi);
    expect(result).toBeDefined();
    const error = `${result.errorType || ''} ${result.errorMessage || ''}`.trim();
    expect(error).toBe('');
    expect(result.success).toBeTruthy();
    expect(result.accounts).toBeDefined();
    expect((result.accounts as any).length).toBeGreaterThan(0);
    const account: TransactionsAccount = (result as any).accounts[0];
    expect(account.accountNumber).not.toBe('');
    expect(account.txns[0].date).toMatch(ISO_DATE_REGEX);

    exportTransactions(COMPANY_ID, result.accounts || []);

    // Validate foreign currency accounts if they exist
    const foreignCurrencyAccounts = result.accounts?.filter(a => a.currency && a.currency !== SHEKEL_CURRENCY);

    testDebug('Total accounts:', result.accounts?.length);
    testDebug('Foreign currency accounts found:', foreignCurrencyAccounts?.length);

    if (foreignCurrencyAccounts && foreignCurrencyAccounts.length > 0) {
      foreignCurrencyAccounts.forEach(account => {
        testDebug(`  - Account: ${account.accountNumber}, Currency: ${account.currency}, Balance: ${account.balance}`);

        expect(account.accountNumber).toMatch(new RegExp(`-${account.currency}$`));
        expect(account.balance).toBeDefined();
        expect(account.txns).toBeDefined();
        // Every transaction must be denominated in the account's own currency.
        account.txns.forEach(txn => {
          expect(txn.originalCurrency).toBe(account.currency);
          expect(txn.date).toMatch(ISO_DATE_REGEX);
        });
      });
    } else {
      testDebug('No foreign currency accounts found - expected if the test account holds no foreign currency');
    }
  });
});

describe('getTransactionIdentifier', () => {
  type ScrapedTransactionForIdentifierTest = Parameters<typeof getTransactionIdentifier>[0];

  // Every value here is invented, no real account data is used.
  function createRow(
    overrides: Partial<ScrapedTransactionForIdentifierTest> = {},
  ): ScrapedTransactionForIdentifierTest {
    return {
      RecTypeSpecified: true,
      MC02PeulaTaaEZ: '2026-03-01T00:00:00',
      MC02ErehTaaEZ: '2026-03-01T00:00:00',
      MC02SchumEZ: -100.5,
      MC02AsmahtaMekoritEZ: '90000001',
      MC02TnuaTeurEZ: 'invented transfer description',
      IsTodayTransaction: false,
      MC02KodGoremEZ: 12,
      MC02SugTnuaKaspitEZ: 34,
      MC02AgidEZ: 56,
      MC02SeifMaralEZ: 78,
      MC02NoseMaralEZ: 90,
      TransactionNumber: null,
      ...overrides,
    };
  }

  describe('by default (legacy identifier)', () => {
    test('should return undefined when the bank sends no asmachta', () => {
      expect(getTransactionIdentifier(createRow({ MC02AsmahtaMekoritEZ: '' }))).toBeUndefined();
    });

    test('should return the asmachta as a number when there is no transaction number', () => {
      expect(getTransactionIdentifier(createRow({ TransactionNumber: null }))).toBe(90000001);
    });

    test('should return the asmachta as a number when the transaction number is 1', () => {
      expect(getTransactionIdentifier(createRow({ TransactionNumber: 1 }))).toBe(90000001);
    });

    test('should combine the asmachta and any other transaction number', () => {
      expect(getTransactionIdentifier(createRow({ TransactionNumber: 2 }))).toBe('90000001-2');
    });

    test('should be the default when the flag is passed as false', () => {
      expect(getTransactionIdentifier(createRow({ TransactionNumber: 2 }), false)).toBe('90000001-2');
    });
  });

  describe('with mizrahi:compositeTransactionIdentifier', () => {
    test('should return undefined when the bank sends no asmachta', () => {
      expect(getTransactionIdentifier(createRow({ MC02AsmahtaMekoritEZ: '' }), true)).toBeUndefined();
    });

    test('should compose the identifier from the asmachta, transaction number, date and amount', () => {
      const identifier = getTransactionIdentifier(
        createRow({ TransactionNumber: 2, MC02PeulaTaaEZ: '2026-03-01T00:00:00', MC02SchumEZ: -100.5 }),
        true,
      );

      expect(identifier).toBe('90000001_2_20260301000000_-100.5');
    });

    test('should use 0 for a missing transaction number', () => {
      expect(getTransactionIdentifier(createRow({ TransactionNumber: null }), true)).toBe(
        '90000001_0_20260301000000_-100.5',
      );
    });

    test('should distinguish two transactions sharing an asmachta with no transaction number', () => {
      const first = createRow({ MC02PeulaTaaEZ: '2026-03-01T00:00:00', MC02SchumEZ: -100.5 });
      const second = createRow({ MC02PeulaTaaEZ: '2026-03-04T00:00:00', MC02SchumEZ: -250.75 });

      expect(getTransactionIdentifier(first, true)).not.toBe(getTransactionIdentifier(second, true));
    });

    test('should distinguish two transactions sharing an asmachta and transaction number 1', () => {
      const first = createRow({ TransactionNumber: 1, MC02SchumEZ: -100.5 });
      const second = createRow({ TransactionNumber: 1, MC02SchumEZ: -250.75 });

      expect(getTransactionIdentifier(first, true)).not.toBe(getTransactionIdentifier(second, true));
    });

    test('should distinguish two transactions sharing an asmachta and a repeated transaction number', () => {
      const first = createRow({ TransactionNumber: 7, MC02PeulaTaaEZ: '2026-03-01T00:00:00' });
      const second = createRow({ TransactionNumber: 7, MC02PeulaTaaEZ: '2026-03-09T00:00:00' });

      expect(getTransactionIdentifier(first, true)).not.toBe(getTransactionIdentifier(second, true));
    });

    test('should derive the same identifier twice for the same transaction', () => {
      expect(getTransactionIdentifier(createRow({ TransactionNumber: 3 }), true)).toBe(
        getTransactionIdentifier(createRow({ TransactionNumber: 3 }), true),
      );
    });

    test('should not depend on IsTodayTransaction, which changes between scrapes', () => {
      expect(getTransactionIdentifier(createRow({ IsTodayTransaction: true }), true)).toBe(
        getTransactionIdentifier(createRow({ IsTodayTransaction: false }), true),
      );
    });
    });
  });
});

const afterLoginSelector = '#dropdownBasic';
const invalidPasswordSelector = 'a[href*="https://sc.mizrahi-tefahot.co.il/SCServices/SC/P010.aspx"]';
const LOGIN_PAGE_URL = 'https://www.mizrahi-tefahot.co.il/login/index.html#/main/auth-page-he';
const CHANGE_PASSWORD_PAGE_URL = 'https://www.mizrahi-tefahot.co.il/login/index.html#/change/pass-he';
/** What puppeteer's own `waitForSelector` falls back to when no timeout is passed. */
const PUPPETEER_DEFAULT_TIMEOUT = 30000;
const POST_LOGIN_TIMEOUT = PUPPETEER_DEFAULT_TIMEOUT;
/** The timeout the change password wait used to get, and win the race with. */
const OLD_CHANGE_PASSWORD_TIMEOUT = 20000;

interface FakePageScript {
  /** Selector -> the moment, in ms from now, at which the element shows up. */
  elementsAppearingAt?: Record<string, number>;
  /** A url the page navigates to, and when it does so. */
  navigatesTo?: { url: string; at: number };
}

/**
 * The smallest page `postLogin` and the login result lookup can run against: a scripted set of
 * elements and at most one navigation, both driven by timers so that fake timers control them.
 */
function createFakePage({ elementsAppearingAt = {}, navigatesTo }: FakePageScript): Page {
  const present = new Set<string>();
  let currentUrl = LOGIN_PAGE_URL;

  Object.entries(elementsAppearingAt).forEach(([selector, appearsAt]) => {
    setTimeout(() => present.add(selector), appearsAt);
  });

  if (navigatesTo) {
    setTimeout(() => {
      currentUrl = navigatesTo.url;
    }, navigatesTo.at);
  }

  return {
    url: () => currentUrl,
    evaluate: () => Promise.resolve(currentUrl),
    $: (selector: string) => Promise.resolve(present.has(selector) ? {} : null),
    $$: () => Promise.resolve([]),
    waitForSelector: (selector: string, { timeout = PUPPETEER_DEFAULT_TIMEOUT }: { timeout?: number }) =>
      new Promise((resolve, reject) => {
        const appearsAt = elementsAppearingAt[selector];
        if (appearsAt !== undefined && appearsAt <= timeout) {
          setTimeout(() => resolve({}), appearsAt);
        } else {
          setTimeout(
            () =>
              reject(new Error(`Waiting for selector \`${selector}\` failed: Waiting failed: ${timeout}ms exceeded`)),
            timeout,
          );
        }
      }),
  } as unknown as Page;
}

describe('Mizrahi post login', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('resolves when the post login element appears, even after the old 20 second timeout', async () => {
    const page = createFakePage({ elementsAppearingAt: { [afterLoginSelector]: 25000 } });

    const pending = postLogin(page, POST_LOGIN_TIMEOUT);
    let settled = false;
    const tracked = pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await jest.advanceTimersByTimeAsync(OLD_CHANGE_PASSWORD_TIMEOUT + 1000);
    // Under the old shortest-clock-wins race, this had already failed by now.
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(5000);
    await tracked;
    await expect(pending).resolves.toBeUndefined();
  });

  test('resolves on the change password url, and the login result lookup calls it a change password', async () => {
    const page = createFakePage({ navigatesTo: { url: CHANGE_PASSWORD_PAGE_URL, at: 25000 } });

    const pending = postLogin(page, POST_LOGIN_TIMEOUT);
    await jest.advanceTimersByTimeAsync(26000);
    await expect(pending).resolves.toBeUndefined();

    const scraper = new MizrahiScraper({ companyId: CompanyTypes.mizrahi, startDate: new Date(2020, 0, 1) });
    (scraper as unknown as { page: Page }).page = page;
    const { possibleResults } = scraper.getLoginOptions({ username: 'username', password: 'password' });

    const currentUrl = await getCurrentUrl(page, true);
    await expect(getKeyByValue(possibleResults, currentUrl, page)).resolves.toBe(LoginResults.ChangePassword);
  });

  test('resolves when the invalid password element appears', async () => {
    const page = createFakePage({ elementsAppearingAt: { [invalidPasswordSelector]: 3000 } });

    const pending = postLogin(page, POST_LOGIN_TIMEOUT);
    await jest.advanceTimersByTimeAsync(3000);

    await expect(pending).resolves.toBeUndefined();
  });

  test('names every wait, and singles out none of them, when nothing appears', async () => {
    const page = createFakePage({});

    const thrown = postLogin(page, POST_LOGIN_TIMEOUT).catch((e: unknown) => e);
    await jest.advanceTimersByTimeAsync(POST_LOGIN_TIMEOUT + 1000);
    const error = await thrown;

    expect(error).toBeInstanceOf(TimeoutError);
    const { message } = error as Error;
    expect(message).toBe(POST_LOGIN_TIMEOUT_MESSAGE);
    expect(message).toContain('post-login element');
    expect(message).toContain('invalid-password element');
    expect(message).toContain('change-password url');
    // The bug: whatever went wrong, the change password wait's own timeout message was the reason given.
    expect(message).not.toContain('waiting for url to be');
  });
});
