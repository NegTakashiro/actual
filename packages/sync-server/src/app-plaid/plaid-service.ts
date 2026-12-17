import createDebug from 'debug';

import { SecretName, secretsService } from '#services/secrets-service';

const debugSensitive = createDebug('actual-sensitive:plaid');

const PLAID_BASE_URLS = {
  sandbox: 'https://sandbox.plaid.com',
  production: 'https://production.plaid.com',
} as const;

export type PlaidEnvironment = keyof typeof PLAID_BASE_URLS;

// Plaid caps /transactions/get at 500 transactions a page.
const TRANSACTIONS_PAGE_SIZE = 500;

export type PlaidBalances = {
  available: number | null;
  current: number | null;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
};

export type PlaidAccount = {
  account_id: string;
  balances: PlaidBalances;
  mask: string | null;
  name: string;
  official_name: string | null;
  type: string;
  subtype: string | null;
};

export type PlaidItem = {
  item_id: string;
  institution_id?: string | null;
  institution_name?: string | null;
};

export type PlaidTransaction = {
  transaction_id: string;
  account_id: string;
  // Positive when money leaves the account, negative when it arrives.
  amount: number;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
  date: string;
  authorized_date: string | null;
  name: string;
  merchant_name?: string | null;
  original_description?: string | null;
  pending: boolean;
  pending_transaction_id: string | null;
  payment_channel?: string;
  personal_finance_category?: {
    primary: string;
    detailed: string;
  } | null;
};

type PlaidErrorBody = {
  error_type?: string;
  error_code?: string;
  error_message?: string;
  display_message?: string | null;
};

export class PlaidApiError extends Error {
  errorType: string;
  errorCode: string;

  constructor(body: PlaidErrorBody, status: number) {
    super(
      body.display_message ||
        body.error_message ||
        `Plaid request failed with status ${status}`,
    );
    this.name = 'PlaidApiError';
    this.errorType = body.error_type ?? 'API_ERROR';
    this.errorCode = body.error_code ?? 'UNKNOWN';
  }
}

type PlaidCredentials = {
  clientId: string;
  secret: string;
  environment: PlaidEnvironment;
  accessTokens: string[];
};

function parseEnvironment(value: string | null | undefined): PlaidEnvironment {
  return value === 'production' ? 'production' : 'sandbox';
}

function parseAccessTokens(value: string | null | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map(token => token.trim())
    .filter(Boolean);
}

function getCredentials(): PlaidCredentials | null {
  const clientId = secretsService.get(SecretName.plaid_clientId);
  const secret = secretsService.get(SecretName.plaid_secret);
  const accessTokens = parseAccessTokens(
    secretsService.get(SecretName.plaid_accessTokens),
  );

  if (!clientId || !secret || accessTokens.length === 0) {
    return null;
  }

  return {
    clientId,
    secret,
    environment: parseEnvironment(
      secretsService.get(SecretName.plaid_environment),
    ),
    accessTokens,
  };
}

async function plaidPost<T>(
  credentials: PlaidCredentials,
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(
    PLAID_BASE_URLS[credentials.environment] + path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: credentials.clientId,
        secret: credentials.secret,
        ...body,
      }),
    },
  );

  const json: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    debugSensitive('Plaid %s failed: %O', path, json);
    throw new PlaidApiError(
      typeof json === 'object' && json !== null ? json : {},
      response.status,
    );
  }

  return json as T;
}

type AccountsGetResponse = {
  accounts: PlaidAccount[];
  item: PlaidItem;
};

async function getAccountsForToken(
  credentials: PlaidCredentials,
  accessToken: string,
) {
  return plaidPost<AccountsGetResponse>(credentials, '/accounts/get', {
    access_token: accessToken,
  });
}

// Finds which of the configured access tokens an account belongs to, since
// Actual only stores the Plaid account id when it links an account.
async function findAccount(credentials: PlaidCredentials, accountId: string) {
  for (const accessToken of credentials.accessTokens) {
    const { accounts, item } = await getAccountsForToken(
      credentials,
      accessToken,
    );
    const account = accounts.find(a => a.account_id === accountId);
    if (account) {
      return { accessToken, account, item };
    }
  }

  return null;
}

type TransactionsGetResponse = {
  transactions: PlaidTransaction[];
  total_transactions: number;
};

async function getTransactions(
  credentials: PlaidCredentials,
  accessToken: string,
  accountId: string,
  startDate: string,
  endDate: string,
) {
  const transactions: PlaidTransaction[] = [];
  let total = Infinity;

  while (transactions.length < total) {
    const page = await plaidPost<TransactionsGetResponse>(
      credentials,
      '/transactions/get',
      {
        access_token: accessToken,
        start_date: startDate,
        end_date: endDate,
        options: {
          account_ids: [accountId],
          count: TRANSACTIONS_PAGE_SIZE,
          offset: transactions.length,
        },
      },
    );

    transactions.push(...page.transactions);
    total = page.total_transactions;

    if (page.transactions.length === 0) {
      break;
    }
  }

  return transactions;
}

export const plaidService = {
  getCredentials,
  getAccountsForToken,
  findAccount,
  getTransactions,
};
