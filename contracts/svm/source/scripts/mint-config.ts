import { PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import { isPdaInitialized } from "./solana-admin-utils.ts";

export interface MintConfigArgs {
  // An Anchor Program built from the escrow's IDL, whose wallet is the token config authority.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  program: any;
  protocolConfig: PublicKey;
  mint: PublicKey;
  mintFeeConfig: PublicKey;
  feePercentage6: number;
  minFee6: number;
  maxFee6: number;
  // Whether the escrow pins a permanent delegate (v5).
  pinsDelegate: boolean;
  // null when the mint has no permanent delegate.
  permanentDelegate: PublicKey | null;
}

/**
 * Allowlists the mint with its fees, or updates the fees of a mint that is already allowlisted.
 * Returns the signature of every transaction sent.
 */
export async function configureMint(args: MintConfigArgs): Promise<string[]> {
  const { program, protocolConfig, mint, mintFeeConfig, permanentDelegate } =
    args;
  const accounts = {
    tokenConfigAuthority: program.provider.publicKey,
    protocolConfig,
    mintAccount: mint,
    mintFeeConfig,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
  const signatures: string[] = [];
  const setFees = program.methods
    .setMintFeeConfig(
      new BN(args.feePercentage6),
      new BN(args.minFee6),
      new BN(args.maxFee6)
    )
    .accountsPartial(accounts);

  const allowed = await isPdaInitialized(
    program.provider.connection,
    mintFeeConfig,
    program.programId,
    "MintFeeConfig"
  );
  if (!allowed) {
    // One transaction, so no deposit can land while the mint is allowed with a zero fee.
    console.log("[1/1] Allowlisting mint and setting fee config...");
    const allowMint = await program.methods
      .allowMint(
        ...(args.pinsDelegate ? [permanentDelegate ?? PublicKey.default] : [])
      )
      .accountsPartial({ ...accounts, systemProgram: SystemProgram.programId })
      .instruction();
    const tx = await setFees.preInstructions([allowMint]).rpc();
    console.log(`  tx: ${tx}`);
    return [tx];
  }

  if (permanentDelegate) {
    const stored = await program.account.mintFeeConfig.fetch(mintFeeConfig);
    if (stored.permanentDelegate.equals(permanentDelegate)) {
      console.log("[1/2] Mint already allowlisted with this delegate.");
    } else {
      console.log(
        `[1/2] Re-pinning permanent delegate ${stored.permanentDelegate.toBase58()} -> ${permanentDelegate.toBase58()}...`
      );
      const tx = await program.methods
        .pinMintPermanentDelegate(permanentDelegate)
        .accountsPartial(accounts)
        .rpc();
      console.log(`  tx: ${tx}`);
      signatures.push(tx);
    }
  } else {
    console.log("[1/2] Mint already allowlisted, skipping.");
  }

  console.log("[2/2] Setting fee config...");
  const tx = await setFees.rpc();
  console.log(`  tx: ${tx}`);
  signatures.push(tx);
  return signatures;
}
