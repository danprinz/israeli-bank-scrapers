import { type Page } from 'puppeteer';
import { fetchCardBalances, parseCardListBalances } from './base-isracard-amex';

const CARD_LIST_PAGE_URL = 'https://digital.isracard.co.il/personalarea/cardlist/?WebPage=true';
const CARD_LIST_TEXT = `
  עבור כרטיס שמסתיים ב7392
  ניצלת עד כה 9,564.99 מתוך מסגרת האשראי 15,500 נכון לתאריך 10/08/2026
`;

/** A page that serves the card-list text and records every navigation it is asked to make. */
function createCardListPage() {
  const visited: string[] = [];
  const page = {
    goto: (url: string) => {
      visited.push(url);
      return Promise.resolve(null);
    },
    url: () => visited[visited.length - 1] ?? 'about:blank',
    waitForFunction: () => Promise.resolve(),
    evaluate: () => Promise.resolve(CARD_LIST_TEXT),
  } as unknown as Page;
  return { page, visited };
}

describe('fetchCardBalances', () => {
  test('reads the card-list page by default', async () => {
    const { page, visited } = createCardListPage();

    const balances = await fetchCardBalances(page, CARD_LIST_PAGE_URL, {});

    expect(visited).toEqual([CARD_LIST_PAGE_URL]);
    expect(balances.get('7392')?.balance).toBe(-9564.99);
  });

  test('never opens the card-list page under isracard-amex:skipCardBalances', async () => {
    const { page, visited } = createCardListPage();

    const balances = await fetchCardBalances(page, CARD_LIST_PAGE_URL, {
      optInFeatures: ['isracard-amex:skipCardBalances'],
    });

    expect(visited).toEqual([]);
    expect(balances.size).toBe(0);
  });
});

describe('parseCardListBalances', () => {
  test('parses card balance, balance date, and credit frame from the card-list page', () => {
    const balances = parseCardListBalances(`
      עבור כרטיס שמסתיים ב7392
      ניצלת עד כה 9,564.99 מתוך מסגרת האשראי 15,500 נכון לתאריך 10/08/2026
    `);

    expect(balances.get('7392')).toEqual({
      balance: -9564.99,
      balanceDate: '2026-08-10T00:00:00',
      cardFrame: 15500,
    });
  });

  test('skips card sections without a complete balance', () => {
    const balances = parseCardListBalances('עבור כרטיס שמסתיים ב7392');

    expect(balances.size).toBe(0);
  });

  test('derives an Isracard card balance from its credit frame and remaining credit', () => {
    const balances = parseCardListBalances(`
      מסטרקארד
      7392
      ₪9,564.99 לחיוב ב-10.08
      מסגרת: ₪15,500
      נותר לניצול: ₪5,935.01
    `);

    expect(balances.get('7392')).toEqual({
      balance: -9564.99,
      balanceDate: '2026-08-10T00:00:00',
      cardFrame: 15500,
    });
  });

  test('parses an Isracard card without a displayed billing date', () => {
    const balances = parseCardListBalances(`
      מסטרקארד
      7392 מבוטל
      מסגרת: ₪15,500
      נותר לניצול: ₪15,500
    `);

    expect(balances.get('7392')).toEqual({
      balance: 0,
      cardFrame: 15500,
    });
  });

  test('uses a single displayed Isracard billing date for cards without one', () => {
    const balances = parseCardListBalances(`
      מסטרקארד
      7392
      ₪9,564.99 לחיוב ב-10.09
      מסגרת: ₪15,500
      נותר לניצול: ₪5,935.01
      1234
      מסגרת: ₪5,000
      נותר לניצול: ₪4,328.00
    `);

    expect(balances.get('1234')).toEqual({
      balance: -672,
      balanceDate: '2026-09-10T00:00:00',
      cardFrame: 5000,
    });
  });

  test('does not use a shared Isracard billing date for a zero-frame card', () => {
    const balances = parseCardListBalances(`
      מסטרקארד
      7392
      ₪9,564.99 לחיוב ב-10.09
      מסגרת: ₪15,500
      נותר לניצול: ₪5,935.01
      1234 מבוטל
      מסגרת: ₪0
      נותר לניצול: ₪0.00
    `);

    expect(balances.get('1234')).toEqual({
      balance: 0,
      cardFrame: 0,
    });
  });
});
