import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handlers as app } from './app-plaid';

const secrets: Record<string, string | null> = {};

vi.mock('#services/secrets-service', () => ({
  SecretName: {
    plaid_clientId: 'plaid_clientId',
    plaid_secret: 'plaid_secret',
    plaid_environment: 'plaid_environment',
    plaid_accessTokens: 'plaid_accessTokens',
  },
  secretsService: {
    get: vi.fn((key: string) => secrets[key] ?? null),
  },
}));

vi.mock('#util/validate-budget-session', () => ({
  validateGlobalBankSyncSession: (
    _req: unknown,
    _res: unknown,
    next: () => void,
  ) => next(),
}));

vi.mock('#util/middlewares', () => ({
  requestLoggerMiddleware: (_req: unknown, _res: unknown, next: () => void) =>
    next(),
  validateSessionMiddleware: (_req: unknown, _res: unknown, next: () => void) =>
    next(),
}));

const checking = {
  account_id: 'acc_checking',
  balances: {
    available: 90.5,
    current: 100.25,
    iso_currency_code: 'USD',
    unofficial_currency_code: null,
  },
  mask: '1234',
  name: 'Plaid Checking',
  official_name: 'Plaid Gold Checking',
  type: 'depository',
  subtype: 'checking',
};

const creditCard = {
  account_id: 'acc_credit',
  balances: {
    available: null,
    current: 410,
    iso_currency_code: 'USD',
    unofficial_currency_code: null,
  },
  mask: null,
  name: 'Plaid Credit Card',
  official_name: null,
  type: 'credit',
  subtype: 'credit card',
};

type PlaidRoutes = Record<string, (body: Record<string, unknown>) => unknown>;

function mockPlaid(routes: PlaidRoutes) {
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init.body));
    const handler = routes[path];
    if (!handler) {
      return new Response(
        JSON.stringify({ error_code: 'NOT_FOUND', error_type: 'API_ERROR' }),
        { status: 404 },
      );
    }
    const result = handler(body);
    if (result instanceof Response) {
      return result;
    }
    return new Response(JSON.stringify(result), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('app-plaid', () => {
  beforeEach(() => {
    secrets.plaid_clientId = 'client-id';
    secrets.plaid_secret = 'secret';
    secrets.plaid_environment = 'sandbox';
    secrets.plaid_accessTokens = 'access-a, access-b';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const key of Object.keys(secrets)) {
      delete secrets[key];
    }
  });

  it('reports not configured without an access token', async () => {
    secrets.plaid_accessTokens = ' , ';

    const res = await request(app).post('/status').send({});

    expect(res.body).toEqual({ status: 'ok', data: { configured: false } });
  });

  it('lists accounts from every access token with signed balances', async () => {
    const fetchMock = mockPlaid({
      '/accounts/get': body =>
        body.access_token === 'access-a'
          ? {
              accounts: [checking],
              item: { item_id: 'item_a', institution_name: 'First Bank' },
            }
          : {
              accounts: [creditCard],
              item: { item_id: 'item_b', institution_id: 'ins_2' },
            },
    });

    const res = await request(app).post('/accounts').send({});

    expect(fetchMock).toHaveBeenCalledWith(
      'https://sandbox.plaid.com/accounts/get',
      expect.anything(),
    );
    expect(res.body.data.accounts).toEqual([
      {
        account_id: 'acc_checking',
        name: 'Plaid Gold Checking (1234)',
        institution: 'First Bank',
        balance: 100.25,
      },
      {
        account_id: 'acc_credit',
        name: 'Plaid Credit Card',
        institution: 'ins_2',
        orgId: 'ins_2',
        balance: -410,
      },
    ]);
  });

  it('uses the production host when configured', async () => {
    secrets.plaid_environment = 'production';
    const fetchMock = mockPlaid({
      '/accounts/get': () => ({ accounts: [], item: { item_id: 'item' } }),
    });

    await request(app).post('/accounts').send({});

    expect(fetchMock).toHaveBeenCalledWith(
      'https://production.plaid.com/accounts/get',
      expect.anything(),
    );
  });

  it('converts transactions to Actual signs and pages through results', async () => {
    const transactionsCalls: Record<string, unknown>[] = [];
    mockPlaid({
      '/accounts/get': body =>
        body.access_token === 'access-b'
          ? { accounts: [checking], item: { item_id: 'item_b' } }
          : { accounts: [creditCard], item: { item_id: 'item_a' } },
      '/transactions/get': body => {
        transactionsCalls.push(body);
        const options = body.options as { offset: number };
        const all = [
          {
            transaction_id: 'tx_coffee',
            account_id: 'acc_checking',
            amount: 4.33,
            iso_currency_code: 'USD',
            unofficial_currency_code: null,
            date: '2026-12-10',
            authorized_date: '2026-12-09',
            name: 'STARBUCKS #123',
            merchant_name: 'Starbucks',
            pending: false,
            pending_transaction_id: null,
            personal_finance_category: {
              primary: 'FOOD_AND_DRINK',
              detailed: 'FOOD_AND_DRINK_COFFEE',
            },
          },
          {
            transaction_id: 'tx_pay',
            account_id: 'acc_checking',
            amount: -1500,
            iso_currency_code: 'USD',
            unofficial_currency_code: null,
            date: '2026-12-12',
            authorized_date: null,
            name: 'PAYROLL',
            pending: true,
            pending_transaction_id: null,
          },
        ];
        return {
          transactions: all.slice(options.offset, options.offset + 1),
          total_transactions: all.length,
        };
      },
    });

    const res = await request(app)
      .post('/transactions')
      .send({ accountId: 'acc_checking', startDate: '2026-12-01' });

    expect(res.body.status).toBe('ok');
    expect(transactionsCalls).toHaveLength(2);
    expect(transactionsCalls[0]).toMatchObject({
      access_token: 'access-b',
      start_date: '2026-12-01',
      options: { account_ids: ['acc_checking'], offset: 0 },
    });
    expect(transactionsCalls[1]).toMatchObject({ options: { offset: 1 } });

    const { data } = res.body;
    expect(data.startingBalance).toBe(10025);
    expect(data.transactions.booked).toHaveLength(1);
    expect(data.transactions.pending).toHaveLength(1);
    expect(
      data.transactions.all.map(
        (t: { transactionId: string }) => t.transactionId,
      ),
    ).toEqual(['tx_pay', 'tx_coffee']);
    expect(data.transactions.booked[0]).toMatchObject({
      payeeName: 'Starbucks',
      notes: 'STARBUCKS #123',
      date: '2026-12-10',
      transactionAmount: { amount: -4.33, currency: 'USD' },
    });
    expect(data.transactions.pending[0].transactionAmount.amount).toBe(1500);
  });

  it('passes Plaid error codes through so sync can report them', async () => {
    mockPlaid({
      '/accounts/get': () =>
        new Response(
          JSON.stringify({
            error_type: 'ITEM_ERROR',
            error_code: 'ITEM_LOGIN_REQUIRED',
            error_message: 'the login details of this item have changed',
            display_message: null,
          }),
          { status: 400 },
        ),
    });

    const res = await request(app)
      .post('/transactions')
      .send({ accountId: 'acc_checking', startDate: '2026-12-01' });

    expect(res.body.data).toEqual({
      error_type: 'ITEM_ERROR',
      error_code: 'ITEM_LOGIN_REQUIRED',
      error: 'the login details of this item have changed',
    });
  });
});
