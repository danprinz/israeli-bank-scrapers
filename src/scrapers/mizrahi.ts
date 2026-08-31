import moment from 'moment';
import { type Frame, type HTTPRequest, type Page } from 'puppeteer';
import { SHEKEL_CURRENCY } from '../constants';
import {
  pageEvalAll,
  waitUntilElementDisappear,
  waitUntilElementFound,
  waitUntilIframeFound,
} from '../helpers/elements-interactions';
import { fetchPostWithinPage } from '../helpers/fetch';
import { waitForUrl } from '../helpers/navigation';
import { TimeoutError } from '../helpers/waiting';
import { type Transaction, TransactionStatuses, TransactionTypes, type TransactionsAccount } from '../transactions';
import { BaseScraperWithBrowser, LoginResults, type PossibleLoginResults } from './base-scraper-with-browser';
import { ScraperErrorTypes } from './errors';
import { getDebug } from '../helpers/debug';
import { getRawTransaction } from '../helpers/transactions';
import { type ScraperOptions } from './interface';

const debug = getDebug('mizrahi');

interface ScrapedTransaction {
  RecTypeSpecified: boolean;
  MC02PeulaTaaEZ: string;
  MC02SchumEZ: number;
  MC02AsmahtaMekoritEZ: string;
  MC02TnuaTeurEZ: string;
  IsTodayTransaction: boolean;
  MC02ErehTaaEZ: string;
  MC02ShowDetailsEZ?: string;
  MC02KodGoremEZ: any;
  MC02SugTnuaKaspitEZ: any;
  MC02AgidEZ: any;
  MC02SeifMaralEZ: any;
  MC02NoseMaralEZ: any;
  TransactionNumber: any;
}

interface ScrapedTransactionsResult {
  header: {
    success: boolean;
    messages: { text: string }[];
  };
  body: {
    fields: {
      Yitra: string;
    };
    table: {
      rows: ScrapedTransaction[];
    };
  };
}

type MoreDetailsResponse = {
  body: {
    fields: [
      [
        {
          Records: [
            {
              Fields: Array<{
                Label: string;
                Value: string;
              }>;
            },
          ];
        },
      ],
    ];
  };
};

type MoreDetails = {
  entries: Record<string, string>;
  memo: string | undefined;
};

/** One currency held in the foreign currency (מט"ח) account, with its balance. */
interface ScrapedForeignCurrencyBalance {
  /** Balance in the currency itself, e.g. '1661.28' for USD. */
  ITRAT_FCR_BOOKED: string;
  ITRAT_FCR_PENDING: string;
  /** Internal currency code, e.g. '1' for USD. Joins to the transaction rows. */
  MATBEA_CODE: string;
  MATBEA_NAME: string;
  MATBEA_SHORT_NAME: string;
  /** ISO currency code, e.g. 'USD'. */
  MATBEA_SYMBOL: string;
  /** The same balance converted to ILS. */
  ITRA_NIS: string;
  KVUTZAT_CHESHBON_CODE: string;
  KVUTZAT_CHESHBON_NAME: string;
}

interface ScrapedForeignCurrencyTransaction {
  TRANSACTION_DATE: string;
  /** Value date. */
  ERECH_DATE: string;
  TEUR_TNUA_DESC: string;
  SUG_ISKA_CODE: string;
  SUG_ISKA_DESC: string;
  ASMACHTA: string;
  /** Signed amount in the transaction's currency, e.g. '-3.28'. */
  TNUA_AMT: string;
  /** Running balance after the transaction. */
  ITRA_CURRENT_AMT: string;
  NE_ID_NUM: string;
  ISKA_RATE: string;
  MATBEA_CODE: string;
  KABAH_CODE: string;
  KABAH_NAME: string;
  SWIFT_ID: string;
  TNUA_NUM: string;
  /** Security name, when the transaction relates to one (e.g. a dividend). */
  NE_NAME: string | null;
}

/** Pending rows carry a subset of the fields, and lack a description. */
interface ScrapedForeignCurrencyPendingTransaction {
  TRANSACTION_DATE: string;
  ERECH_DATE: string;
  SUG_ISKA_CODE: string;
  SUG_ISKA_DESC: string;
  TNUA_AMT: string;
  ASMACHTA: string;
  ITRA_CURRENT_AMT: string;
  MATBEA_CODE: string;
  TNUA_NUM: string;
  KABAH_CODE: string;
  KABAH_NAME: string;
}

interface ScrapedForeignCurrencyResult {
  body: {
    table: {
      rows: {
        RET_CODE: string;
        RET_MESSAGE: string;
        ITRAT_FCR_NIS_BOOKED: string;
        ITRAT_FCR_NIS_PENDING: string;
        FCR_AGG_DATA_ARR: ScrapedForeignCurrencyBalance[];
        FCR_TRANS_DATA_ARR: ScrapedForeignCurrencyTransaction[];
        FCR_PENDING_TRANS_ARR: ScrapedForeignCurrencyPendingTransaction[];
      };
      isHasMoreRows: boolean;
    };
  };
}

const BASE_WEBSITE_URL = 'https://www.mizrahi-tefahot.co.il';
const LOGIN_URL = `${BASE_WEBSITE_URL}/login/index.html#/auth-page-he`;
const BASE_APP_URL = 'https://mto.mizrahi-tefahot.co.il';
const AFTER_LOGIN_BASE_URL = /https:\/\/mto\.mizrahi-tefahot\.co\.il\/OnlineApp\/.*/;
const OSH_PAGE = '/osh/legacy/legacy-Osh-Main';
const TRANSACTIONS_PAGE = '/osh/legacy/root-main-osh-p428New';
const FOREIGN_CURRENCY_REQUEST_PATH = '/api/mth/getMatachTnuotYetrot';
const TRANSACTIONS_REQUEST_PATH = '/api/SkyOSH/get428Index';
/** `codeMatbea` sentinel that asks the server for every currency at once. */
const ALL_CURRENCIES_CODE = '999';
/** `RET_CODE` value the foreign currency endpoint returns on success (`RET_MESSAGE` is then 'תקין'). */
const FOREIGN_CURRENCY_SUCCESS_CODE = '1';
const FOREIGN_CURRENCY_DATE_FORMAT = 'YYYY-MM-DD HH:mm:ss';
const PENDING_TRANSACTIONS_PAGE = '/osh/legacy/legacy-Osh-p420';
const PENDING_TRANSACTIONS_IFRAME = 'p420.aspx';
const MORE_DETAILS_URL = `${BASE_APP_URL}/Online/api/OSH/getMaherBerurimSMF`;
/**
 * A forced password change lands on the login SPA's `change` route, whose children are
 * `#/change/pass-he`, `#/change/pass-en` and the matching `end-pass-*` confirmation pages.
 * The older `#/change-pass` spelling is kept as an alternative in case an older bundle is served.
 */
const CHANGE_PASSWORD_URL = /https:\/\/www\.mizrahi-tefahot\.co\.il\/login\/[^#]*#\/change(-pass|\/|$)/;
const DATE_FORMAT = 'DD/MM/YYYY';
const MAX_ROWS_PER_REQUEST = 10000000000;

const usernameSelector = '#userNumberDesktopHeb';
const passwordSelector = '#passwordDesktopHeb';
const submitButtonSelector = 'button.btn.btn-primary';
const invalidPasswordSelector = 'a[href*="https://sc.mizrahi-tefahot.co.il/SCServices/SC/P010.aspx"]';
const afterLoginSelector = '#dropdownBasic';
const loginSpinnerSelector = 'div.ngx-overlay.loading-foreground';
const accountDropDownItemSelector = '#AccountPicker .item';
const pendingTrxIdentifierId = '#ctl00_ContentPlaceHolder2_panel1';
const checkingAccountTabHebrewName = 'עובר ושב';
const checkingAccountTabEnglishName = 'Checking Account';
const genericDescriptions = ['העברת יומן לבנק זר מסניף זר'];

function createLoginFields(credentials: ScraperSpecificCredentials) {
  return [
    { selector: usernameSelector, value: credentials.username },
    { selector: passwordSelector, value: credentials.password },
  ];
}

async function isLoggedIn(options: { page?: Page | undefined } | undefined) {
  if (!options?.page) {
    return false;
  }
  const oshXPath = `//a//span[contains(., "${checkingAccountTabHebrewName}") or contains(., "${checkingAccountTabEnglishName}")]`;
  const oshTab = await options.page.$$(`xpath${oshXPath}`);
  return oshTab.length > 0;
}

function getPossibleLoginResults(page: Page): PossibleLoginResults {
  return {
    [LoginResults.Success]: [AFTER_LOGIN_BASE_URL, isLoggedIn],
    [LoginResults.InvalidPassword]: [async () => !!(await page.$(invalidPasswordSelector))],
    [LoginResults.ChangePassword]: [CHANGE_PASSWORD_URL],
  };
}

function getStartMoment(optionsStartDate: Date) {
  const defaultStartMoment = moment().subtract(1, 'years');
  const startDate = optionsStartDate || defaultStartMoment.toDate();
  return moment.max(defaultStartMoment, moment(startDate));
}

async function getExtraTransactionDetails(
  page: Page,
  item: ScrapedTransaction,
  apiHeaders: Record<string, string>,
): Promise<MoreDetails> {
  try {
    debug('getExtraTransactionDetails for item:', item);
    if (item.MC02ShowDetailsEZ === '1') {
      const tarPeula = moment(item.MC02PeulaTaaEZ);
      const tarErech = moment(item.MC02ErehTaaEZ);

      const params = {
        inKodGorem: item.MC02KodGoremEZ,
        inAsmachta: item.MC02AsmahtaMekoritEZ,
        inSchum: item.MC02SchumEZ,
        inNakvanit: item.MC02KodGoremEZ,
        inSugTnua: item.MC02SugTnuaKaspitEZ,
        inAgid: item.MC02AgidEZ,
        inTarPeulaFormatted: tarPeula.format(DATE_FORMAT),
        inTarErechFormatted: (tarErech.year() > 2000 ? tarErech : tarPeula).format(DATE_FORMAT),
        inKodNose: item.MC02SeifMaralEZ,
        inKodTatNose: item.MC02NoseMaralEZ,
        inTransactionNumber: item.TransactionNumber,
      };

      const response = await fetchPostWithinPage<MoreDetailsResponse>(page, MORE_DETAILS_URL, params, apiHeaders);
      const details = response?.body.fields?.[0]?.[0]?.Records?.[0].Fields;
      debug('fetch details for', params, 'details:', details);
      if (Array.isArray(details) && details.length > 0) {
        const entries = details.map(record => [record.Label.trim(), record.Value.trim()]);
        return {
          entries: Object.fromEntries(entries),
          memo: entries
            .filter(([label]) => ['שם', 'מהות', 'חשבון'].some(key => label.startsWith(key)))
            .map(([label, value]) => `${label} ${value}`)
            .join(', '),
        };
      }
    }
  } catch (error) {
    debug('Error fetching extra transaction details:', error);
  }

  return {
    entries: {},
    memo: undefined,
  };
}

function createDataFromRequest(request: HTTPRequest, optionsStartDate: Date) {
  const data = JSON.parse(request.postData() || '{}');

  data.inFromDate = getStartMoment(optionsStartDate).format(DATE_FORMAT);
  data.inToDate = moment().format(DATE_FORMAT);
  data.table.maxRow = MAX_ROWS_PER_REQUEST;

  return data;
}

function createHeadersFromRequest(request: HTTPRequest) {
  return {
    mizrahixsrftoken: request.headers().mizrahixsrftoken,
    'Content-Type': request.headers()['content-type'],
  };
}

function getCompositeTransactionIdentifier(row: ScrapedTransaction): string {
  // The bank reuses an asmachta (MC02AsmahtaMekoritEZ) across unrelated transactions, and
  // TransactionNumber is neither always sent nor unique within an asmachta, so the asmachta on its
  // own does not identify a transaction. Compose the identifier from the other fields the bank
  // already sends for the row: its transaction date and its amount.
  // Every part comes from the response body, never from the scrape time or the row's position in
  // the response, so the same transaction yields the same identifier on every scrape.
  // This is opt-in ('mizrahi:compositeTransactionIdentifier') because it changes the identifier of
  // transactions that consumers have already imported.
  const transactionNumber = row.TransactionNumber ? String(row.TransactionNumber) : '0';
  const transactionDate = (row.MC02PeulaTaaEZ || '').replace(/\D/g, '');

  return `${row.MC02AsmahtaMekoritEZ}_${transactionNumber}_${transactionDate}_${row.MC02SchumEZ}`;
}

/**
 * A single asmachta can cover several transactions, distinguished only by their transaction number,
 * so the number is appended whenever it is not the first of its group.
 */
function buildTransactionIdentifier(
  asmachta: string,
  transactionNumber: string | number | null | undefined,
): string | number | undefined {
  if (!asmachta) {
    return undefined;
  }
  if (transactionNumber && String(transactionNumber) !== '1') {
    return `${asmachta}-${transactionNumber}`;
  }
  return parseInt(asmachta, 10);
}

export function getTransactionIdentifier(
  row: ScrapedTransaction,
  compositeTransactionIdentifier: boolean = false,
): string | number | undefined {
  if (!row.MC02AsmahtaMekoritEZ) {
    return undefined;
  }
  if (compositeTransactionIdentifier) {
    return getCompositeTransactionIdentifier(row);
  }
  return buildTransactionIdentifier(row.MC02AsmahtaMekoritEZ, row.TransactionNumber);
}

async function convertTransactions(
  txns: ScrapedTransaction[],
  getMoreDetails: (row: ScrapedTransaction) => Promise<MoreDetails>,
  pendingIfTodayTransaction: boolean = false,
  options?: ScraperOptions,
): Promise<Transaction[]> {
  return Promise.all(
    txns.map(async row => {
      const moreDetails = await getMoreDetails(row);

      const txnDate = moment(row.MC02PeulaTaaEZ, moment.HTML5_FMT.DATETIME_LOCAL_SECONDS).toISOString();

      const result: Transaction = {
        type: TransactionTypes.Normal,
        identifier: getTransactionIdentifier(
          row,
          options?.optInFeatures?.includes('mizrahi:compositeTransactionIdentifier'),
        ),
        date: txnDate,
        processedDate: txnDate,
        originalAmount: row.MC02SchumEZ,
        originalCurrency: SHEKEL_CURRENCY,
        chargedAmount: row.MC02SchumEZ,
        description: row.MC02TnuaTeurEZ,
        memo: moreDetails?.memo,
        status:
          pendingIfTodayTransaction && row.IsTodayTransaction
            ? TransactionStatuses.Pending
            : TransactionStatuses.Completed,
      };

      if (options?.includeRawTransaction) {
        result.rawTransaction = getRawTransaction({
          ...row,
          additionalInformation: moreDetails.entries,
        });
      }

      return result;
    }),
  );
}

async function extractPendingTransactions(page: Frame): Promise<Transaction[]> {
  const pendingTxn = await pageEvalAll(page, 'tr.rgRow, tr.rgAltRow', [], trs => {
    return trs.map(tr => Array.from(tr.querySelectorAll('td'), td => td.textContent || ''));
  });

  return pendingTxn
    .map(([dateStr, description, incomeAmountStr, amountStr]) => ({
      date: moment(dateStr, 'DD/MM/YY').toISOString(),
      amount: parseFloat(amountStr.replaceAll(',', '')),
      description,
      incomeAmountStr, // TODO: handle incomeAmountStr once we know the sign of it
    }))
    .filter(txn => txn.date)
    .map(({ date, description, amount }) => ({
      type: TransactionTypes.Normal,
      date,
      processedDate: date,
      originalAmount: amount,
      originalCurrency: SHEKEL_CURRENCY,
      chargedAmount: amount,
      description,
      status: TransactionStatuses.Pending,
    }));
}

function convertForeignCurrencyTransaction(
  row: ScrapedForeignCurrencyTransaction | ScrapedForeignCurrencyPendingTransaction,
  currency: string,
  status: TransactionStatuses,
  options?: ScraperOptions,
): Transaction {
  const txnDate = moment(row.TRANSACTION_DATE, FOREIGN_CURRENCY_DATE_FORMAT).toISOString();
  const valueDate = moment(row.ERECH_DATE, FOREIGN_CURRENCY_DATE_FORMAT);
  const amount = parseFloat(row.TNUA_AMT);

  // Pending rows carry no description, so fall back to the transaction type description.
  const description = ('TEUR_TNUA_DESC' in row ? row.TEUR_TNUA_DESC : '') || row.SUG_ISKA_DESC || '';
  // Security-related movements (dividends, withholding tax) name the security they came from.
  const securityName = 'NE_NAME' in row ? row.NE_NAME : undefined;

  const result: Transaction = {
    type: TransactionTypes.Normal,
    identifier: buildTransactionIdentifier(row.ASMACHTA, row.TNUA_NUM),
    date: txnDate,
    processedDate: valueDate.isValid() ? valueDate.toISOString() : txnDate,
    originalAmount: amount,
    originalCurrency: currency,
    chargedAmount: amount,
    description,
    memo: securityName || undefined,
    status,
  };

  if (options?.includeRawTransaction) {
    result.rawTransaction = getRawTransaction(row);
  }

  return result;
}

/**
 * The pending array always contains at least one row, and contains a single all-empty placeholder
 * row when there is nothing pending, so rows without a usable date and amount are dropped.
 */
function isPopulatedForeignCurrencyRow(
  row: ScrapedForeignCurrencyTransaction | ScrapedForeignCurrencyPendingTransaction,
): boolean {
  return (
    moment(row.TRANSACTION_DATE, FOREIGN_CURRENCY_DATE_FORMAT).isValid() && Number.isFinite(parseFloat(row.TNUA_AMT))
  );
}

/**
 * Fetches the foreign currency (מט"ח) account, which lives on its own page but is served by the same
 * session and the same `mizrahixsrftoken` as the checking account, so the request can be issued
 * directly rather than by navigating the SPA.
 *
 * The endpoint is scoped server-side to the currently selected account, so this must be called while
 * the account it belongs to is the selected one.
 *
 * Each currency held becomes its own account, following the convention used for Hapoalim forex
 * accounts: `<checking account number>-<currency>`, with `currency` set on the account.
 */
async function fetchForeignCurrencyAccounts(
  page: Page,
  accountNumber: string,
  transactionsRequestUrl: string,
  apiHeaders: Record<string, string>,
  options: ScraperOptions,
): Promise<TransactionsAccount[]> {
  // Derived from the checking account's URL so that both the 'Online' and 'OnlinePilot' variants work.
  const url = transactionsRequestUrl.replace(TRANSACTIONS_REQUEST_PATH, FOREIGN_CURRENCY_REQUEST_PATH);
  const startMoment = getStartMoment(options.startDate);
  const data = {
    codeMatbea: ALL_CURRENCIES_CODE,
    startDate: startMoment.format(DATE_FORMAT),
    endDate: moment().format(DATE_FORMAT),
  };

  debug('fetching foreign currency accounts from %s with %o', url, data);
  const response = await fetchPostWithinPage<ScrapedForeignCurrencyResult>(page, url, data, apiHeaders);

  const rows = response?.body?.table?.rows;
  if (!rows) {
    throw new Error('Foreign currency response is missing its table rows');
  }
  if (rows.RET_CODE !== FOREIGN_CURRENCY_SUCCESS_CODE) {
    throw new Error(`Error fetching foreign currency transactions. Response message: ${rows.RET_MESSAGE || ''}`);
  }
  if (response?.body.table.isHasMoreRows) {
    debug('WARNING: the foreign currency response reports more rows than were returned');
  }

  const balances = rows.FCR_AGG_DATA_ARR || [];
  const completed = (rows.FCR_TRANS_DATA_ARR || []).filter(isPopulatedForeignCurrencyRow);
  const pending = (rows.FCR_PENDING_TRANS_ARR || []).filter(isPopulatedForeignCurrencyRow);
  debug('found %d currencies, %d transactions, %d pending', balances.length, completed.length, pending.length);

  const accounts: TransactionsAccount[] = [];

  for (const currencyBalance of balances) {
    const currency = currencyBalance.MATBEA_SYMBOL;
    if (!currency) {
      debug('skipping currency code %s which has no ISO symbol', currencyBalance.MATBEA_CODE);
      continue;
    }

    const balance = parseFloat(currencyBalance.ITRAT_FCR_BOOKED);
    const byCurrency = (row: { MATBEA_CODE: string }) => row.MATBEA_CODE === currencyBalance.MATBEA_CODE;

    const txns = [
      ...completed
        .filter(byCurrency)
        .map(row => convertForeignCurrencyTransaction(row, currency, TransactionStatuses.Completed, options)),
      ...pending
        .filter(byCurrency)
        .map(row => convertForeignCurrencyTransaction(row, currency, TransactionStatuses.Pending, options)),
    ];

    // The bank reports every currency it can hold, so skip the ones that are not actually in use.
    if (balance === 0 && txns.length === 0) {
      debug('skipping %s (zero balance and no transactions)', currency);
      continue;
    }

    // Mirrors the checking account workaround: the API returns transactions before the requested date.
    const txnsAfterStartDate = txns.filter(txn => moment(txn.date).isSameOrAfter(startMoment));

    accounts.push({
      accountNumber: `${accountNumber}-${currency}`,
      currency,
      balance,
      txns: txnsAfterStartDate,
    });
    debug(
      'added foreign currency account %s-%s with %d transactions',
      accountNumber,
      currency,
      txnsAfterStartDate.length,
    );
  }

  return accounts;
}

/** Puppeteer's own default, used when the caller did not configure `defaultTimeout`. */
const DEFAULT_POST_LOGIN_TIMEOUT = 30000;

export const POST_LOGIN_TIMEOUT_MESSAGE =
  'timed out waiting for any of: post-login element, invalid-password element, change-password url';

/**
 * Waits for whichever of the three post-login outcomes the site produces first.
 *
 * All three waits share one timeout, so none of them can win on the clock alone, and the wait
 * settles on the first one to *succeed* rather than the first one to settle, so a wait that merely
 * timed out can no longer present itself as the outcome. When all three fail, the error names all
 * three rather than naming one of them as though it were the diagnosis.
 *
 * The url wait reads `page.url()` rather than `window.location.href`: puppeteer updates the frame
 * url on within-document navigations, so it does observe this site's hash routes, and unlike an
 * in-page evaluation it cannot fail transiently while the page is navigating.
 */
export async function postLogin(page: Page, timeout = DEFAULT_POST_LOGIN_TIMEOUT) {
  try {
    await Promise.any([
      waitUntilElementFound(page, afterLoginSelector, false, timeout),
      waitUntilElementFound(page, invalidPasswordSelector, false, timeout),
      waitForUrl(page, CHANGE_PASSWORD_URL, timeout),
    ]);
  } catch (e) {
    // The individual failures only name the selector or url that was waited for, never page content.
    const reasons = (e instanceof AggregateError ? e.errors : [e]).map((reason: unknown) =>
      reason instanceof Error ? reason.message : String(reason),
    );
    debug('post login: every wait failed: %o', reasons);
    throw new TimeoutError(POST_LOGIN_TIMEOUT_MESSAGE);
  }
}

type ScraperSpecificCredentials = { username: string; password: string };

class MizrahiScraper extends BaseScraperWithBrowser<ScraperSpecificCredentials> {
  getLoginOptions(credentials: ScraperSpecificCredentials) {
    return {
      loginUrl: LOGIN_URL,
      fields: createLoginFields(credentials),
      submitButtonSelector,
      checkReadiness: async () => waitUntilElementDisappear(this.page, loginSpinnerSelector),
      postAction: async () => postLogin(this.page, this.options.defaultTimeout),
      possibleResults: getPossibleLoginResults(this.page),
    };
  }

  async fetchData() {
    await this.page.$eval('#dropdownBasic, .item', el => (el as HTMLElement).click());

    const numOfAccounts = (await this.page.$$(accountDropDownItemSelector)).length;

    try {
      const results: TransactionsAccount[] = [];

      for (let i = 0; i < numOfAccounts; i += 1) {
        if (i > 0) {
          await this.page.$eval('#dropdownBasic, .item', el => (el as HTMLElement).click());
        }

        await this.page.$eval(`${accountDropDownItemSelector}:nth-child(${i + 1})`, el => (el as HTMLElement).click());
        results.push(...(await this.fetchAccount()));
      }

      return {
        success: true,
        accounts: results,
      };
    } catch (e) {
      return {
        success: false,
        errorType: ScraperErrorTypes.Generic,
        errorMessage: (e as Error).message,
      };
    }
  }

  private async getPendingTransactions(): Promise<Transaction[]> {
    await this.page.$eval(`a[href*="${PENDING_TRANSACTIONS_PAGE}"]`, el => (el as HTMLElement).click());
    const frame = await waitUntilIframeFound(this.page, f => f.url().includes(PENDING_TRANSACTIONS_IFRAME));
    const isPending = await waitUntilElementFound(frame, pendingTrxIdentifierId)
      .then(() => true)
      .catch(() => false);
    if (!isPending) {
      return [];
    }

    const pendingTxn = await extractPendingTransactions(frame);
    return pendingTxn;
  }

  private async fetchAccount() {
    await this.page.waitForSelector(`a[href*="${OSH_PAGE}"]`);
    await this.page.$eval(`a[href*="${OSH_PAGE}"]`, el => (el as HTMLElement).click());
    await waitUntilElementFound(this.page, `a[href*="${TRANSACTIONS_PAGE}"]`);

    // The click below is what triggers the transactions request, so the wait has to be listening
    // before it happens. The request is matched on its path alone because the app is served under
    // more than one prefix ('Online', 'OnlinePilot'), and the one in use can change without notice.
    const transactionsRequest = this.page.waitForRequest(request => request.url().includes(TRANSACTIONS_REQUEST_PATH));
    // Keeps a timeout from surfacing as an unhandled rejection when the account number throws first.
    transactionsRequest.catch(() => {});

    await this.page.$eval(`a[href*="${TRANSACTIONS_PAGE}"]`, el => (el as HTMLElement).click());

    const accountNumberElement = await this.page.$('#dropdownBasic b span');
    const accountNumberHandle = await accountNumberElement?.getProperty('title');
    const accountNumber = (await accountNumberHandle?.jsonValue()) as string;
    if (!accountNumber) {
      throw new Error('Account number not found');
    }

    const request = await transactionsRequest.catch(() => {
      throw new TimeoutError(`timed out waiting for a request to ${TRANSACTIONS_REQUEST_PATH}`);
    });
    const requestUrl = request.url();
    const apiHeaders = createHeadersFromRequest(request);
    debug('found the transactions request at %s', requestUrl);

    const response = await fetchPostWithinPage<ScrapedTransactionsResult>(
      this.page,
      requestUrl,
      createDataFromRequest(request, this.options.startDate),
      apiHeaders,
    );

    if (!response || response.header.success === false) {
      throw new Error(
        `Error fetching transaction. Response message: ${response ? response.header.messages[0].text : ''}`,
      );
    }

    const relevantRows = response.body.table.rows.filter(row => row.RecTypeSpecified);
    const oshTxn = await convertTransactions(
      relevantRows,
      this.options.additionalTransactionInformation
        ? row => getExtraTransactionDetails(this.page, row, apiHeaders)
        : () => Promise.resolve({ entries: {}, memo: undefined }),
      this.options.optInFeatures?.includes('mizrahi:pendingIfTodayTransaction'),
      this.options,
    );

    oshTxn
      .filter(txn => this.shouldMarkAsPending(txn))
      .forEach(txn => {
        txn.status = TransactionStatuses.Pending;
      });

    // workaround for a bug which the bank's API returns transactions before the requested start date
    const startMoment = getStartMoment(this.options.startDate);
    const oshTxnAfterStartDate = oshTxn.filter(txn => moment(txn.date).isSameOrAfter(startMoment));

    const pendingTxn = await this.getPendingTransactions();
    const allTxn = oshTxnAfterStartDate.concat(pendingTxn);

    const oshAccount: TransactionsAccount = {
      accountNumber,
      txns: allTxn,
      balance: +response.body.fields?.Yitra,
    };

    if (!this.options.optInFeatures?.includes('mizrahi:foreignCurrencyAccounts')) {
      return [oshAccount];
    }

    try {
      const foreignCurrencyAccounts = await fetchForeignCurrencyAccounts(
        this.page,
        accountNumber,
        requestUrl,
        apiHeaders,
        this.options,
      );
      return [oshAccount, ...foreignCurrencyAccounts];
    } catch (e) {
      // Never let the foreign currency accounts break the checking account scrape.
      debug('failed to fetch foreign currency accounts: %s', (e as Error).message);
      return [oshAccount];
    }
  }

  private shouldMarkAsPending(txn: Transaction): boolean {
    if (this.options.optInFeatures?.includes('mizrahi:pendingIfNoIdentifier') && !txn.identifier) {
      debug(`Marking transaction '${txn.description}' as pending due to no identifier.`);
      return true;
    }

    if (
      this.options.optInFeatures?.includes('mizrahi:pendingIfHasGenericDescription') &&
      genericDescriptions.includes(txn.description)
    ) {
      debug(`Marking transaction '${txn.description}' as pending due to generic description.`);
      return true;
    }

    return false;
  }
}

export default MizrahiScraper;
