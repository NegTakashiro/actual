import React, { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { ButtonWithLoading } from '@actual-app/components/button';
import { Input } from '@actual-app/components/input';
import { Select } from '@actual-app/components/select';
import { Text } from '@actual-app/components/text';
import { View } from '@actual-app/components/view';
import { send } from '@actual-app/core/platform/client/connection';

import { Error as ErrorAlert } from '#components/alerts';
import { Link } from '#components/common/Link';
import {
  Modal,
  ModalButtons,
  ModalCloseButton,
  ModalHeader,
} from '#components/common/Modal';
import { FormField, FormLabel } from '#components/forms';
import type { Modal as ModalType } from '#modals/modalsSlice';
import { getSecretsError } from '#util/error';

type PlaidInitialiseModalProps = Extract<
  ModalType,
  { name: 'plaid-init' }
>['options'];

type PlaidEnvironment = 'sandbox' | 'production';

export const PlaidInitialiseModal = ({
  onSuccess,
}: PlaidInitialiseModalProps) => {
  const { t } = useTranslation();
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [environment, setEnvironment] = useState<PlaidEnvironment>('sandbox');
  const [accessTokens, setAccessTokens] = useState('');
  const [isValid, setIsValid] = useState(true);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(
    t(
      'It is required to provide a Client ID, a Secret and at least one Access Token.',
    ),
  );

  const onSubmit = async (close: () => void) => {
    if (!clientId || !secret || !accessTokens.trim()) {
      setIsValid(false);
      return;
    }

    setIsLoading(true);

    const secrets = [
      { name: 'plaid_clientId', value: clientId.trim() },
      { name: 'plaid_secret', value: secret.trim() },
      { name: 'plaid_environment', value: environment },
      { name: 'plaid_accessTokens', value: accessTokens.trim() },
    ];

    for (const { name, value } of secrets) {
      const { error, reason } =
        (await send('secret-set', { name, value })) || {};
      if (error) {
        setIsValid(false);
        setError(getSecretsError(error, reason));
        setIsLoading(false);
        return;
      }
    }

    setIsLoading(false);
    onSuccess();
    close();
  };

  return (
    <Modal name="plaid-init" containerProps={{ style: { width: 340 } }}>
      {({ state }) => (
        <>
          <ModalHeader
            title={t('Set-up Plaid')}
            rightContent={<ModalCloseButton onPress={() => state.close()} />}
          />
          <View style={{ display: 'flex', gap: 10 }}>
            <Text>
              <Trans>
                To enable bank sync via Plaid you need API keys from the{' '}
                <Link
                  variant="external"
                  to="https://dashboard.plaid.com/developers/keys"
                  linkColor="purple"
                >
                  Plaid dashboard
                </Link>{' '}
                and an access token for each bank login you have connected.
                Separate several access tokens with commas.
              </Trans>
            </Text>

            <FormField>
              <FormLabel title={t('Client ID:')} htmlFor="clientId-field" />
              <Input
                id="clientId-field"
                type="password"
                value={clientId}
                onChangeValue={value => {
                  setClientId(value);
                  setIsValid(true);
                }}
              />
            </FormField>

            <FormField>
              <FormLabel title={t('Secret:')} htmlFor="secret-field" />
              <Input
                id="secret-field"
                type="password"
                value={secret}
                onChangeValue={value => {
                  setSecret(value);
                  setIsValid(true);
                }}
              />
            </FormField>

            <FormField>
              <FormLabel
                title={t('Environment:')}
                htmlFor="environment-field"
              />
              <Select
                id="environment-field"
                options={[
                  ['sandbox', t('Sandbox')],
                  ['production', t('Production')],
                ]}
                value={environment}
                onChange={value => setEnvironment(value)}
              />
            </FormField>

            <FormField>
              <FormLabel
                title={t('Access Tokens:')}
                htmlFor="accessTokens-field"
              />
              <Input
                id="accessTokens-field"
                type="password"
                value={accessTokens}
                onChangeValue={value => {
                  setAccessTokens(value);
                  setIsValid(true);
                }}
              />
            </FormField>

            {!isValid && <ErrorAlert>{error}</ErrorAlert>}
          </View>

          <ModalButtons>
            <ButtonWithLoading
              variant="primary"
              autoFocus
              isLoading={isLoading}
              onPress={() => {
                void onSubmit(() => state.close());
              }}
            >
              <Trans>Save and continue</Trans>
            </ButtonWithLoading>
          </ModalButtons>
        </>
      )}
    </Modal>
  );
};
