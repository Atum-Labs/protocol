import { isPdaInitialized } from "../scripts/solana-admin-utils";
import {
  anchor,
  escrowProgram,
  fulfillmentProgram,
  provider,
  expect,
  Keypair,
  PublicKey,
  SystemProgram,
  createMint,
  ensureFulfillmentProxyInitialized,
  ensureProtocolInitialized,
  getMintFeeConfigAddress,
} from "./helpers";

describe("20. Admin script PDA check", () => {
  const { connection } = provider;
  const admin = provider.wallet.payer as Keypair;
  let escrowConfig: PublicKey;
  let proxyConfig: PublicKey;

  before(async () => {
    escrowConfig = await ensureProtocolInitialized(escrowProgram, provider);
    proxyConfig = await ensureFulfillmentProxyInitialized(
      fulfillmentProgram,
      provider
    );
  });

  // Sends a PDA the rent for an empty account, as anyone can before the program creates it.
  async function preFund(pda: PublicKey) {
    await provider.sendAndConfirm(
      new anchor.web3.Transaction().add(
        SystemProgram.transfer({
          fromPubkey: admin.publicKey,
          toPubkey: pda,
          lamports: await connection.getMinimumBalanceForRentExemption(0),
        })
      )
    );
    const account = await connection.getAccountInfo(pda);
    expect(account!.owner.equals(SystemProgram.programId)).to.equal(true);
  }

  it("20.1 a pre-funded MintFeeConfig still needs allow_mint", async () => {
    const mint = await createMint(connection, admin, admin.publicKey, null, 6);
    const mintFeeConfig = getMintFeeConfigAddress(
      mint,
      escrowProgram.programId
    );
    const isInitialized = () =>
      isPdaInitialized(
        connection,
        mintFeeConfig,
        escrowProgram.programId,
        "MintFeeConfig"
      );

    expect(await isInitialized(), "missing").to.equal(false);
    await preFund(mintFeeConfig);
    expect(await isInitialized(), "pre-funded").to.equal(false);

    await escrowProgram.methods
      .allowMint(PublicKey.default)
      .accountsPartial({
        tokenConfigAuthority: admin.publicKey,
        protocolConfig: escrowConfig,
        mintAccount: mint,
        mintFeeConfig,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    expect(await isInitialized(), "allowed").to.equal(true);
  });

  it("20.2 a pre-funded ProtocolConfig still needs initialize_protocol", async () => {
    const programId = Keypair.generate().publicKey;
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("protocol_config")],
      programId
    );
    await preFund(pda);
    expect(
      await isPdaInitialized(connection, pda, programId, "ProtocolConfig")
    ).to.equal(false);
  });

  it("20.3 the live escrow and proxy ProtocolConfig count as initialized", async () => {
    for (const [pda, programId] of [
      [escrowConfig, escrowProgram.programId],
      [proxyConfig, fulfillmentProgram.programId],
    ] as const) {
      expect(
        await isPdaInitialized(connection, pda, programId, "ProtocolConfig")
      ).to.equal(true);
    }
  });

  it("20.4 an account of another program or type is refused", async () => {
    for (const [programId, accountName] of [
      [fulfillmentProgram.programId, "ProtocolConfig"],
      [escrowProgram.programId, "MintFeeConfig"],
    ] as const) {
      const failure = await isPdaInitialized(
        connection,
        escrowConfig,
        programId,
        accountName
      ).then(
        () => "",
        (err: Error) => err.message
      );
      expect(failure).to.contain(
        `is not a ${accountName} of program ${programId.toBase58()}`
      );
    }
  });
});
