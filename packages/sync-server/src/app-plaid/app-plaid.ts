import express from 'express';

import { handleError } from '#app-gocardless/util/handle-error';
import {
  requestLoggerMiddleware,
  validateSessionMiddleware,
} from '#util/middlewares';
import { validateGlobalBankSyncSession } from '#util/validate-budget-session';

import { PlaidApiError, plaidService } from './plaid-service';
import type { PlaidAccount, PlaidTransaction } from './plaid-service';

type ActualPlaidTransaction = {
  booked: boolean;
  date: string;
  payeeName: string;
  notes: string;
  transactionId: string;
  sortOrder: number;
  transactionAmount: { amount: number; currency: string };
  category?: string;
  pendingTransactionId?: string | null;
};

const app = express();
export { app as handlers };
app.use(express.json());
app.use(requestLoggerMiddleware);
// SECURITY NOTE (intended behaviour - not a vulnerability):
// Routes below that read bank data with stored credentials only require a
// valid session; they deliberately do NOT check the user's role. Setting
// server-wide (global) bank-sync credentials is admin-only, but every
// signed-in user on that server may use them. This is a supported feature
// and will remain; budgets with their own credentials use those instead.
// API keys need explicit permission to sync shared connections.
// All users on one server are trusted; roles are not a security boundary.
// See SECURITY.md ("Threat model" and "Out of scope").
const bankSync = express.Router();
bankSync.use(validateGlobalBankSyncSession);
app.use(bankSync);
app.use(validateSessionMiddleware);

bankSync.post(
  '/status',
  handleError(async (_req, res) => {
    res.send({
      status: 'ok',
      data: {
        configured: plaidService.getCredentials() != null,
      },
    });
  }),
);

app.post(
  '/accounts',
  handleError(async (_req, res) => {
    const credentials = plaidService.getCredentials();
    if (!credentials) {
      res.send({
        status: 'ok',
        data: {
          error: 'Plaid credentials are not configured',
        },
      });
      return;
    }

    try {
      const accounts = [];
      for (const accessToken of credentials.accessTokens) {
        const { accounts: tokenAccounts, item } =
          await plaidService.getAccountsForToken(credentials, accessToken);

        for (const account of tokenAccounts) {
          accounts.push({
            account_id: account.account_id,
            name: getAccountName(account),
            institution: item.institution_name ?? item.institution_id ?? '',
            orgId: item.institution_id ?? undefined,
            balance: getSignedBalance(account),
          });
        }
      }

      res.send({
        status: 'ok',
        data: {
          accounts,
        },
      });
    } catch (error) {
      res.send({
        status: 'ok',
        data: getErrorData(error),
      });
    }
  }),
);

bankSync.post(
  '/transactions',
  handleError(async (req, res) => {
    const { accountId, startDate } = req.body || {};

    if (!accountId || !startDate) {
      res.send({
        status: 'ok',
        data: {
          error: 'accountId and startDate are required',
        },
      });
      return;
    }

    const credentials = plaidService.getCredentials();
    if (!credentials) {
      res.send({
        status: 'ok',
        data: {
          error: 'Plaid credentials are not configured',
        },
      });
      return;
    }

    try {
      const found = await plaidService.findAccount(credentials, accountId);
      if (!found) {
        res.send({
          status: 'ok',
          data: {
            error: 'Account not found in any configured Plaid access token',
          },
        });
        return;
      }

      const { accessToken, account } = found;
      const currency = getCurrency(account.balances);
      const endDate = getToday();
      const plaidTransactions = await plaidService.getTransactions(
        credentials,
        accessToken,
        accountId,
        startDate > endDate ? endDate : startDate,
        endDate,
      );

      const startingBalance = Math.round(getSignedBalance(account) * 100);
      const balances = [
        {
          balanceAmount: {
            amount: startingBalance,
            currency,
          },
          balanceType: 'expected',
          referenceDate: endDate,
        },
      ];

      if (account.balances.available != null) {
        balances.push({
          balanceAmount: {
            amount: Math.round(account.balances.available * 100),
            currency,
          },
          balanceType: 'interimAvailable',
          referenceDate: endDate,
        });
      }

      const all: ActualPlaidTransaction[] = [];
      const booked: ActualPlaidTransaction[] = [];
      const pending: ActualPlaidTransaction[] = [];

      for (const trans of plaidTransactions) {
        if (trans.date < startDate) {
          continue;
        }

        const converted = convertTransaction(trans, currency);
        if (converted.booked) {
          booked.push(converted);
        } else {
          pending.push(converted);
        }
        all.push(converted);
      }

      const sortFunction = (
        a: ActualPlaidTransaction,
        b: ActualPlaidTransaction,
      ) => b.sortOrder - a.sortOrder;

      res.send({
        status: 'ok',
        data: {
          balances,
          startingBalance,
          transactions: {
            all: all.sort(sortFunction),
            booked: booked.sort(sortFunction),
            pending: pending.sort(sortFunction),
          },
        },
      });
    } catch (error) {
      res.send({
        status: 'ok',
        data: getErrorData(error),
      });
    }
  }),
);

function getAccountName(account: PlaidAccount) {
  const name = account.official_name || account.name;
  return account.mask ? `${name} (${account.mask})` : name;
}

// Plaid reports what is owed on credit cards and loans as a positive
// balance; Actual tracks those accounts as negative.
function isLiability(account: PlaidAccount) {
  return account.type === 'credit' || account.type === 'loan';
}

function getSignedBalance(account: PlaidAccount) {
  const balance = account.balances.current ?? account.balances.available ?? 0;
  return isLiability(account) ? -balance : balance;
}

function getCurrency(balances: PlaidAccount['balances']) {
  return (
    balances.iso_currency_code ?? balances.unofficial_currency_code ?? 'USD'
  );
}

function getToday() {
  return new Date().toISOString().split('T')[0];
}

function convertTransaction(
  trans: PlaidTransaction,
  accountCurrency: string,
): ActualPlaidTransaction {
  return {
    booked: !trans.pending,
    date: trans.date,
    payeeName: trans.merchant_name || trans.name,
    notes: trans.original_description || trans.name,
    transactionId: trans.transaction_id,
    sortOrder: new Date(trans.date).getTime(),
    // Plaid amounts are positive for money leaving the account, which is
    // the opposite of Actual's convention.
    transactionAmount: {
      amount: Math.round(-trans.amount * 100) / 100,
      currency:
        trans.iso_currency_code ??
        trans.unofficial_currency_code ??
        accountCurrency,
    },
    category: trans.personal_finance_category?.detailed,
    pendingTransactionId: trans.pending_transaction_id,
  };
}

function getErrorData(error: unknown) {
  if (error instanceof PlaidApiError) {
    return {
      error_type: error.errorType,
      error_code: error.errorCode,
      error: error.message,
    };
  }

  return {
    error: error instanceof Error ? error.message : String(error),
  };
}
