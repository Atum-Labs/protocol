/**
 * Add a Stellar account to an existing sub-organization by creating a second, Stellar-only wallet
 * (`STELLAR_WALLET_ACCOUNT`). Prints the new `walletId` and the account's `G...` address. A new
 * sub-org does not need this: pass `--stellar` to `create-sub-org` instead.
 *
 * Auth: the sub-org ROOT key (TURNKEY_SUBORG_ROOT_API_*). Running it twice creates two wallets.
 *
 * Usage:
 *   pnpm turnkey:create-stellar-wallet -- --sub-org <sub-org-uuid> [--wallet-name stellar]
 */
import { StrKey } from '@stellar/stellar-sdk';

import { STELLAR_WALLET_ACCOUNT, createWalletWithChainAccounts } from '../src/admin';
import {
  DEFAULT_API_URL,
  activityIdFromError,
  argParser,
  isConsensusNeeded,
  loadScriptEnv,
  makeClient,
  subOrgCreds,
} from './_shared';

async function main() {
  loadScriptEnv();
  const args = argParser();
  const client = makeClient({
    organizationId: args.required('sub-org'),
    apiUrl: args.get('api-url') ?? DEFAULT_API_URL,
    ...subOrgCreds(),
  });

  let result;
  try {
    result = await createWalletWithChainAccounts(client, {
      walletName: args.get('wallet-name') ?? 'stellar',
      customAccounts: [STELLAR_WALLET_ACCOUNT],
    });
  } catch (err) {
    if (!isConsensusNeeded(err)) throw err;
    const activityId = activityIdFromError(err);
    console.error('\nPENDING APPROVAL: the request was accepted, not failed.');
    console.error("The sub-org's root quorum needs more approvers before the wallet is created.");
    if (activityId) console.error(`  activity to approve: ${activityId}`);
    console.error('Approve it in the Turnkey dashboard. Do NOT re-run, that creates a second wallet.');
    process.exit(2);
  }
  const { walletId, addresses } = result;
  const [stellar] = addresses;
  if (!stellar || !StrKey.isValidEd25519PublicKey(stellar)) {
    throw new Error(`Wallet ${walletId} was created, but its address is not a G... strkey: ${stellar}`);
  }

  console.log(`  walletId:        ${walletId}`);
  console.log(`  Stellar address: ${stellar}`);
}

main().catch((err) => {
  console.error('create-stellar-wallet failed:', err);
  process.exit(1);
});
