#!/usr/bin/env ts-node

/**
 * Reads and displays the onchain ProtocolConfig state for both
 * Escrow and FulfillmentProxy programs. With --mint it also shows that mint's
 * escrow MintFeeConfig: its fees and, on a v5 escrow, the pinned permanent delegate.
 *
 * Usage:
 *   npx ts-node scripts/read-state.ts [--rpc <url>] [--mint <mint>]
 *
 * Defaults to SOLANA_RPC_URL env var, then https://api.testnet.solana.com
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getPermanentDelegate, unpackMint } from "@solana/spl-token";
import { verifiedRepoEscrowIdl } from "./escrow-idl-check.ts";
import {
  fetchProtocolConfig,
  formatIdlAuthority,
  formatNullablePubkey,
  loadVerifiedProgramInfo,
} from "./solana-admin-utils.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SVM_ROOT = path.resolve(REPO_ROOT, "..");

function parseArgs(): { rpcUrl: string; mint: PublicKey | null } {
  const args = process.argv.slice(2);
  let rpcUrl = process.env.SOLANA_RPC_URL ?? "https://api.testnet.solana.com";
  let mint: PublicKey | null = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--rpc" && args[i + 1]) {
      rpcUrl = args[i + 1]!;
      i++;
    } else if (args[i] === "--mint" && args[i + 1]) {
      mint = new PublicKey(args[i + 1]!);
      i++;
    }
  }

  return { rpcUrl, mint };
}

async function main(): Promise<void> {
  const { rpcUrl, mint } = parseArgs();
  const connection = new Connection(rpcUrl, "confirmed");

  // Anchor needs a wallet even for reads — use a dummy
  const dummyWallet = new anchor.Wallet(Keypair.generate());

  console.log(`RPC: ${rpcUrl}\n`);

  // --- Escrow ---
  const escrowInfo = await loadVerifiedProgramInfo({
    connection,
    rpcUrl,
    repoRoot: REPO_ROOT,
    programName: "escrow",
  });
  const escrowProvider = new anchor.AnchorProvider(connection, dummyWallet, {
    commitment: "confirmed",
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const escrowProgram = new Program(escrowInfo.idl as any, escrowProvider);

  console.log("=== ESCROW ===");
  console.log(`Cluster:        ${escrowInfo.cluster}`);
  console.log(`Program:        ${escrowInfo.programId.toBase58()}`);
  console.log(`IDL authority:  ${formatIdlAuthority(escrowInfo.idlAccount)}`);
  console.log(`ProtocolConfig: ${escrowInfo.protocolConfig.toBase58()}`);
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const escrowConfig = await fetchProtocolConfig(
      escrowProgram,
      escrowInfo.protocolConfig,
      escrowInfo.label
    );
    console.log(
      `  default_admin:          ${escrowConfig.defaultAdmin.toBase58()}`
    );
    console.log(
      `  token_config_authority: ${escrowConfig.tokenConfigAuthority.toBase58()}`
    );
    console.log(
      `  treasurer:              ${escrowConfig.treasurer.toBase58()}`
    );
    console.log(`  pauser:                 ${escrowConfig.pauser.toBase58()}`);
    console.log(`  paused:                 ${escrowConfig.paused}`);
    console.log(
      `  admin_delay_seconds:    ${escrowConfig.defaultAdminDelaySeconds}`
    );
    console.log(
      `  pending_default_admin:  ${formatNullablePubkey(
        escrowConfig.pendingDefaultAdmin
      )}`
    );
    console.log(
      `  pending_accept_after:   ${formatNullablePubkey(
        escrowConfig.pendingDefaultAdminAcceptAfterTs
      )}`
    );
  } catch (e: unknown) {
    console.log(`  ERROR: ${e instanceof Error ? e.message : e}`);
  }

  if (mint) {
    const [mintFeeConfig] = PublicKey.findProgramAddressSync(
      [Buffer.from("mint_fee_config"), mint.toBuffer()],
      escrowInfo.programId
    );
    console.log(
      `MintFeeConfig:  ${mintFeeConfig.toBase58()} (mint ${mint.toBase58()})`
    );
    try {
      // The repo IDL of the deployed version, used only once the on-chain IDL matches it.
      const { idl } = await verifiedRepoEscrowIdl(
        connection,
        SVM_ROOT,
        escrowInfo
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const accounts = new Program(idl as any, escrowProvider).account as any;
      const config = await accounts.mintFeeConfig.fetchNullable(
        mintFeeConfig,
        "finalized"
      );
      if (config === null) {
        console.log("  not allowlisted");
      } else {
        console.log(
          `  fee_percentage_6:       ${config.feePercentage6.toString()}`
        );
        console.log(`  min_fee_6:              ${config.minFee6.toString()}`);
        console.log(`  max_fee_6:              ${config.maxFee6.toString()}`);
        if (config.permanentDelegate) {
          const pinned: PublicKey = config.permanentDelegate;
          const mintInfo = await connection.getAccountInfo(mint, "finalized");
          if (!mintInfo) throw new Error(`Mint ${mint.toBase58()} not found`);
          const live =
            getPermanentDelegate(unpackMint(mint, mintInfo, mintInfo.owner))
              ?.delegate ?? PublicKey.default;
          const show = (key: PublicKey) =>
            key.equals(PublicKey.default) ? "(none)" : key.toBase58();
          console.log(`  permanent_delegate:     ${show(pinned)}`);
          console.log(`  live_delegate:          ${show(live)}`);
          // A deposit passes when the live delegate is the pinned one or there is none (cleared).
          const passes = live.equals(PublicKey.default) || live.equals(pinned);
          console.log(`  deposit_allowed:        ${passes}`);
        }
      }
    } catch (e: unknown) {
      console.log(`  ERROR: ${e instanceof Error ? e.message : e}`);
    }
  }

  // --- Fulfillment Proxy ---
  const fpInfo = await loadVerifiedProgramInfo({
    connection,
    rpcUrl,
    repoRoot: REPO_ROOT,
    programName: "fulfillment_proxy",
  });
  const fpProvider = new anchor.AnchorProvider(connection, dummyWallet, {
    commitment: "confirmed",
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fpProgram = new Program(fpInfo.idl as any, fpProvider);

  console.log(`\n=== FULFILLMENT PROXY ===`);
  console.log(`Cluster:        ${fpInfo.cluster}`);
  console.log(`Program:        ${fpInfo.programId.toBase58()}`);
  console.log(`IDL authority:  ${formatIdlAuthority(fpInfo.idlAccount)}`);
  console.log(`ProtocolConfig: ${fpInfo.protocolConfig.toBase58()}`);
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fpConfig = await fetchProtocolConfig(
      fpProgram,
      fpInfo.protocolConfig,
      fpInfo.label
    );
    console.log(
      `  default_admin:          ${fpConfig.defaultAdmin.toBase58()}`
    );
    console.log(`  pauser:                 ${fpConfig.pauser.toBase58()}`);
    console.log(`  paused:                 ${fpConfig.paused}`);
    console.log(
      `  admin_delay_seconds:    ${fpConfig.defaultAdminDelaySeconds}`
    );
    console.log(
      `  pending_default_admin:  ${formatNullablePubkey(
        fpConfig.pendingDefaultAdmin
      )}`
    );
    console.log(
      `  pending_accept_after:   ${formatNullablePubkey(
        fpConfig.pendingDefaultAdminAcceptAfterTs
      )}`
    );
  } catch (e: unknown) {
    console.log(`  ERROR: ${e instanceof Error ? e.message : e}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
