import {
  anchor,
  escrowProgram,
  provider,
  DEPOSIT_SEED,
  expect,
  Keypair,
  PublicKey,
  SystemProgram,
  createDelegate,
  depositSigIx,
  refundSigIx,
  releaseSigIx,
  reserveSigIx,
  createPaymentId,
  DEPOSIT_AMOUNT,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  generateFundedKeypair,
  setupMintAndFund,
  createMessage,
  getOrCreateAssociatedTokenAccount,
  DELEGATE_CAPACITY,
  MAX_TRANSFER_SIZE,
  REPLAY_SEED,
  createValidNonce,
  treasurerKeypair,
  ensureProtocolInitialized,
  destinationHash,
  depositComputeBudgetIx,
} from "./helpers";
import {
  createTransferInstruction,
  getAssociatedTokenAddress,
} from "@solana/spl-token";
import { Transaction, sendAndConfirmTransaction } from "@solana/web3.js";

const QUOTE_LOCK_SEED = Buffer.from("quote_lock");

describe("17. One use per reserver and quote hash", () => {
  let mint: PublicKey;
  let mintFeeConfig: PublicKey;
  let authorityAta: PublicKey;
  let protocolConfig: PublicKey;
  let treasuryAta: PublicKey;

  let depositor: Keypair;
  let reserverA: Keypair;
  let reserverB: Keypair;
  let releaser: Keypair;
  let payer: Keypair;
  let delegateSigner: Keypair;
  let delegate: PublicKey;

  interface Opened {
    deposit: PublicKey;
    depositHash: Buffer;
    escrowAta: PublicKey;
    reserver: Keypair;
  }

  const quote = (label: string) => {
    const b = Buffer.alloc(32, 0);
    b.write(label);
    b[31] = 0x7e; // never the zero hash
    return b;
  };

  const lockAddress = (reserver: PublicKey, quoteHash: Buffer) =>
    PublicKey.findProgramAddressSync(
      [QUOTE_LOCK_SEED, reserver.toBuffer(), quoteHash],
      escrowProgram.programId
    )[0];

  before(async () => {
    protocolConfig = await ensureProtocolInitialized(escrowProgram, provider);
    const mintSetup = await setupMintAndFund();
    mint = mintSetup.mint;
    mintFeeConfig = mintSetup.mintFeeConfig!;
    const mainAuthorityAta = mintSetup.authorityTokenAccount;

    treasuryAta = await getOrCreateAssociatedTokenAccount(
      mint,
      treasurerKeypair.publicKey
    );

    [depositor, reserverA, reserverB, releaser, payer] = await Promise.all([
      generateFundedKeypair(),
      generateFundedKeypair(),
      generateFundedKeypair(),
      generateFundedKeypair(),
      generateFundedKeypair(),
    ]);

    authorityAta = await getOrCreateAssociatedTokenAccount(
      mint,
      depositor.publicKey
    );
    await sendAndConfirmTransaction(
      provider.connection,
      new Transaction().add(
        createTransferInstruction(
          mainAuthorityAta,
          authorityAta,
          provider.wallet.publicKey,
          BigInt(600_000_000)
        )
      ),
      [provider.wallet.payer!]
    );

    // One delegate per (depositor, mint) serves every deposit in this suite.
    delegateSigner = await generateFundedKeypair();
    delegate = await createDelegate(
      depositor,
      delegateSigner,
      mint,
      DELEGATE_CAPACITY,
      MAX_TRANSFER_SIZE,
      1
    );
  });

  /** Opens an unreserved deposit for `reserver`, through its own delegate. */
  async function openDeposit(reserver: Keypair): Promise<Opened> {
    const paymentId = createPaymentId();
    const nonce = createValidNonce();
    const issuedAt = new anchor.BN(Math.floor(Date.now() / 1000) - 5);
    const deadline = new anchor.BN(issuedAt.toNumber() + 60);

    const depositHash = await createMessage("deposit", [
      paymentId,
      await destinationHash(),
      depositor.publicKey.toBuffer(),
      mint.toBuffer(),
      DEPOSIT_AMOUNT.toBuffer("le", 8),
      reserver.publicKey.toBuffer(),
      releaser.publicKey.toBuffer(),
      nonce.toBuffer("le", 8),
      issuedAt.toBuffer("le", 8),
      deadline.toBuffer("le", 8),
    ]);
    const [deposit] = PublicKey.findProgramAddressSync(
      [DEPOSIT_SEED, depositHash],
      escrowProgram.programId
    );
    const [replayBucket] = PublicKey.findProgramAddressSync(
      [
        REPLAY_SEED,
        depositor.publicKey.toBuffer(),
        nonce.toBuffer("le", 8).slice(4),
      ],
      escrowProgram.programId
    );
    const escrowAta = await getAssociatedTokenAddress(mint, deposit, true);

    await escrowProgram.methods
      .deposit(
        Array.from(paymentId),
        Array.from(await destinationHash()),
        DEPOSIT_AMOUNT,
        nonce,
        issuedAt,
        deadline
      )
      .accountsPartial({
        reserver: reserver.publicKey,
        releaser: releaser.publicKey,
        escrowDelegate: delegate,
        authority: depositor.publicKey,
        replayBucket,
        authorityAta,
        deposit,
        escrowAta,
        mint,
        protocolConfig,
        mintFeeConfig,
        payer: payer.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .preInstructions([depositComputeBudgetIx(), depositSigIx(delegateSigner, depositHash)])
      .signers([payer])
      .rpc();

    return { deposit, depositHash, escrowAta, reserver };
  }

  function reserveCall(
    d: Opened,
    quoteHash: Buffer,
    recipient: PublicKey,
    recipientWallet = recipient
  ) {
    return createMessage("reserve", [
      recipient.toBuffer(),
      d.depositHash,
      quoteHash,
      DEPOSIT_AMOUNT.toBuffer("le", 8),
    ]).then((message) =>
      escrowProgram.methods
        .reserve(recipient, Array.from(quoteHash), DEPOSIT_AMOUNT)
        .accountsPartial({
          recipientWallet,
          deposit: d.deposit,
          protocolConfig,
          instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
          quoteLock: lockAddress(d.reserver.publicKey, quoteHash),
          payer: payer.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .preInstructions([reserveSigIx(d.reserver, message)])
        .signers([payer])
        .rpc()
    );
  }

  async function release(d: Opened, quoteHash: Buffer, recipient: Keypair) {
    const recipientAta = await getOrCreateAssociatedTokenAccount(
      mint,
      recipient.publicKey
    );
    const message = await createMessage("release", [
      d.depositHash,
      quoteHash,
      recipient.publicKey.toBuffer(),
      DEPOSIT_AMOUNT.toBuffer("le", 8),
    ]);
    await escrowProgram.methods
      .release()
      .accountsPartial({
        protocolConfig,
        deposit: d.deposit,
        escrowAta: d.escrowAta,
        recipient: recipient.publicKey,
        recipientAta,
        depositor: depositor.publicKey,
        depositorAta: authorityAta,
        treasurer: treasurerKeypair.publicKey,
        treasuryAta,
        mint,
        payer: payer.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .preInstructions([releaseSigIx(releaser, message)])
      .signers([payer])
      .rpc();
  }

  /** `quoteHash` is the zero hash for a deposit that was never reserved. */
  async function refund(
    d: Opened,
    quoteHash: Buffer
  ) {
    const message = await createMessage("refund", [d.depositHash, quoteHash]);
    await escrowProgram.methods
      .refund()
      .accountsPartial({
        protocolConfig,
        deposit: d.deposit,
        escrowAta: d.escrowAta,
        depositor: depositor.publicKey,
        depositorAta: authorityAta,
        mint,
        payer: payer.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .preInstructions([refundSigIx(releaser, message)])
      .signers([payer])
      .rpc();
  }

  const expectCode = async (p: Promise<unknown>, code: string) => {
    try {
      await p;
    } catch (err: any) {
      expect(err.error?.errorCode?.code ?? err.toString()).to.include(code);
      return;
    }
    expect.fail(`expected ${code}`);
  };

  const lockExists = async (reserver: PublicKey, quoteHash: Buffer) =>
    (await provider.connection.getAccountInfo(
      lockAddress(reserver, quoteHash)
    )) !== null;

  it("17.1. A second deposit under a held (reserver, quote hash) fails to reserve", async () => {
    const q = quote("17.1");
    const first = await openDeposit(reserverA);
    const second = await openDeposit(reserverA);
    await reserveCall(first, q, Keypair.generate().publicKey);
    expect(await lockExists(reserverA.publicKey, q)).to.equal(true);

    await expectCode(
      reserveCall(second, q, Keypair.generate().publicKey),
      "QuoteHashAlreadyActive"
    );
    // The refused deposit stays unreserved and can still be refunded.
    const info = await escrowProgram.account.depositInfo.fetch(second.deposit);
    expect(info.recipient).to.equal(null);
    await refund(second, Buffer.alloc(32, 0));
  });

  it("17.2. The same key stays consumed after release", async () => {
    const q = quote("17.2");
    const recipient = await generateFundedKeypair();
    const first = await openDeposit(reserverA);
    await reserveCall(first, q, recipient.publicKey);
    await release(first, q, recipient);
    expect(await lockExists(reserverA.publicKey, q)).to.equal(true);

    const second = await openDeposit(reserverA);
    await expectCode(
      reserveCall(second, q, recipient.publicKey),
      "QuoteHashAlreadyActive"
    );
    await refund(second, Buffer.alloc(32, 0));
  });

  it("17.3. The same key stays consumed after refund", async () => {
    const q = quote("17.3");
    const first = await openDeposit(reserverA);
    await reserveCall(first, q, Keypair.generate().publicKey);
    await refund(first, q);
    expect(await lockExists(reserverA.publicKey, q)).to.equal(true);

    const second = await openDeposit(reserverA);
    await expectCode(
      reserveCall(second, q, Keypair.generate().publicKey),
      "QuoteHashAlreadyActive"
    );
    await refund(second, Buffer.alloc(32, 0));
  });

  it("17.4. A different reserver or a different quote hash is unaffected", async () => {
    const q = quote("17.4");
    const held = await openDeposit(reserverA);
    await reserveCall(held, q, Keypair.generate().publicKey);

    // same quote hash, different reserver
    const otherReserver = await openDeposit(reserverB);
    await reserveCall(otherReserver, q, Keypair.generate().publicKey);

    // same reserver, different quote hash
    const q2 = quote("17.4b");
    const otherQuote = await openDeposit(reserverA);
    await reserveCall(otherQuote, q2, Keypair.generate().publicKey);

    await refund(held, q);
    await refund(otherReserver, q);
    await refund(otherQuote, q2);
  });

  it("17.5. Refunding an unreserved deposit needs no lock", async () => {
    const d = await openDeposit(reserverA);
    await refund(d, Buffer.alloc(32, 0));
    expect(await provider.connection.getAccountInfo(d.deposit)).to.equal(null);
  });

  it("17.6. Lamports sent to a lock address in advance do not block the reserve", async () => {
    const q = quote("17.7");
    await sendAndConfirmTransaction(
      provider.connection,
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: lockAddress(reserverA.publicKey, q),
          lamports: 1_000_000,
        })
      ),
      [payer]
    );
    const d = await openDeposit(reserverA);
    await reserveCall(d, q, Keypair.generate().publicKey);
    await refund(d, q);
  });

  it("17.7. Reserve refuses a recipient that cannot be paid", async () => {
    const q = quote("17.8");
    const d = await openDeposit(reserverA);
    const other = await openDeposit(reserverB);
    await expectCode(reserveCall(d, q, PublicKey.default), "RoleAccountNotSet");
    for (const recipient of [
      d.deposit,
      other.deposit,
      protocolConfig,
      authorityAta,
      mint,
    ]) {
      await expectCode(reserveCall(d, q, recipient), "InvalidPayoutWallet");
    }

    const wallet = Keypair.generate().publicKey;
    await expectCode(
      reserveCall(d, q, wallet, Keypair.generate().publicKey),
      "InvalidPublicKey"
    );
    await reserveCall(d, q, wallet);
    await refund(d, q);
    await refund(other, Buffer.alloc(32, 0));
  });
});
