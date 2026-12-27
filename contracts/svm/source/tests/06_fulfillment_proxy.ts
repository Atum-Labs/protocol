import { createHash } from "crypto";
import {
  anchor,
  escrowProgram,
  fulfillmentProgram,
  provider,
  expect,
  expectUnauthorized,
  Keypair,
  PublicKey,
  createPaymentId,
  pauserKeypair,
  secondaryAdminKeypair,
  DEPOSIT_AMOUNT,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  SystemProgram,
  fundPauser,
  fundSecondaryAdmin,
  generateFundedKeypair,
  setupMintAndFund,
  setupTransferHookMint,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  createStrictFulfillArgs,
  createStrictFulfillTimingArgs,
  deriveStrictFulfillment,
  emittedEvents,
  createMint,
  mintTo,
  buildTransferHookRemainingAccounts,
  ensureFulfillmentProxyInitialized,
  setupToken2022MintAndFund,
  MOCK_TRANSFER_HOOK_PROGRAM_ID,
  MINT_DECIMALS,
  REPLAY_HORIZON_SECS,
  TEST_PREDECESSOR_PROXY,
  topUp,
  depositComputeBudgetIx,
  fixedHookExtras,
  sendV0WithLookupTable,
  setTransferHookExtras,
  MAX_COMPUTE_UNIT_LIMIT,
  ensureProtocolInitialized,
  expectAnchorError,
  findProgramEvent,
} from "./helpers";
import {
  createTransferInstruction,
  getAccount as splGetAccount,
  getOrCreateAssociatedTokenAccount as splGetOrCreateAssociatedTokenAccount,
  getAssociatedTokenAddress,
  getAssociatedTokenAddressSync,
  transferChecked,
} from "@solana/spl-token";
import { Transaction, sendAndConfirmTransaction } from "@solana/web3.js";

describe("6. Fulfillment Proxy", () => {
  const STRICT_FULFILLED_EVENT_DISCRIMINATOR = Buffer.from([
    27, 163, 12, 20, 64, 1, 100, 160,
  ]);
  const FULFILLED_EVENT_DISCRIMINATOR = Buffer.from([
    210, 174, 131, 213, 40, 182, 83, 110,
  ]);

  let mint: PublicKey;
  let protocolConfig: PublicKey;
  let settler: Keypair;
  let settlerAta: PublicKey;
  let to: Keypair;
  let toAta: PublicKey;
  let authorityTokenAccount: PublicKey;
  let transferHookMint: PublicKey;
  let transferHookSettlerAta: PublicKey;
  let transferHookToAta: PublicKey;
  let transferHookExtraAccountMetaList: PublicKey;

  before(async () => {
    protocolConfig = await ensureFulfillmentProxyInitialized(
      fulfillmentProgram,
      provider
    );

    // The validator fixture for the settler-scoped predecessor marker uses this signer.
    settler = Keypair.fromSeed(Buffer.alloc(32, 0x52));
    await topUp(settler);
    to = await generateFundedKeypair();

    // Mint enough tokens for the full suite.
    const mintSetup = await setupMintAndFund(6, BigInt(50_000_000_000)); // 50,000 tokens
    mint = mintSetup.mint;
    authorityTokenAccount = mintSetup.authorityTokenAccount;

    settlerAta = await getOrCreateAssociatedTokenAccount(
      mint,
      settler.publicKey
    );
    toAta = await getOrCreateAssociatedTokenAccount(mint, to.publicKey);

    // Transfer a large settler balance for all fulfillment scenarios.
    const transferTx = new Transaction().add(
      createTransferInstruction(
        authorityTokenAccount,
        settlerAta,
        provider.wallet.publicKey,
        BigInt(5_000_000_000) // Transfer 5000 tokens
      )
    );

    await sendAndConfirmTransaction(provider.connection, transferTx, [
      provider.wallet.payer!,
    ]);

    const transferHookMintSetup = await setupTransferHookMint(
      escrowProgram,
      provider,
      provider.wallet.payer as Keypair,
      settler,
      {
        initialMintAmount: 5_000_000_000n,
      }
    );
    transferHookMint = transferHookMintSetup.mint;
    transferHookSettlerAta = transferHookMintSetup.depositorAta;
    transferHookExtraAccountMetaList =
      transferHookMintSetup.extraAccountMetaList;
    const transferHookToAtaAccount = await splGetOrCreateAssociatedTokenAccount(
      provider.connection,
      provider.wallet.payer!,
      transferHookMint,
      to.publicKey,
      false,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    transferHookToAta = transferHookToAtaAccount.address;
  });

  const runStrictFulfill = async ({
    paymentId = createPaymentId(),
    amount = DEPOSIT_AMOUNT,
    timingArgs = createStrictFulfillTimingArgs(),
    settlerSigner = settler,
    payerSigner = settlerSigner,
    fromAta = settlerAta,
    recipient = to,
    recipientAta = toAta,
    mintKey = mint,
  }: {
    paymentId?: Buffer;
    amount?: anchor.BN;
    timingArgs?: ReturnType<typeof createStrictFulfillTimingArgs>;
    settlerSigner?: Keypair;
    payerSigner?: Keypair;
    fromAta?: PublicKey;
    recipient?: Keypair;
    recipientAta?: PublicKey;
    mintKey?: PublicKey;
  } = {}) => {
    const strictArgs = createStrictFulfillArgs(paymentId, amount, timingArgs);
    const signers = payerSigner.publicKey.equals(settlerSigner.publicKey)
      ? [settlerSigner]
      : [settlerSigner, payerSigner];

    const txSig = await fulfillmentProgram.methods
      .strictFulfillV2(...strictArgs)
      .accountsPartial({
        protocolConfig,
        settler: settlerSigner.publicKey,
        payer: payerSigner.publicKey,
        fromAta,
        toAta: recipientAta,
        to: recipient.publicKey,
        mint: mintKey,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers(signers)
      .rpc();

    return { txSig, timingArgs, paymentId, amount };
  };

  const runTransferHookFulfill = async ({
    withRemainingAccounts,
    paymentId = createPaymentId(),
  }: {
    withRemainingAccounts: boolean;
    paymentId?: Buffer;
  }) => {
    const builder = fulfillmentProgram.methods
      .fulfill(Array.from(paymentId), DEPOSIT_AMOUNT)
      .accountsPartial({
        protocolConfig,
        settler: settler.publicKey,
        payer: settler.publicKey,
        fromAta: transferHookSettlerAta,
        toAta: transferHookToAta,
        to: to.publicKey,
        mint: transferHookMint,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([settler]);

    if (withRemainingAccounts) {
      builder.remainingAccounts(
        buildTransferHookRemainingAccounts(transferHookExtraAccountMetaList)
      );
    }

    return builder.rpc();
  };

  const runTransferHookStrictFulfill = async ({
    withRemainingAccounts,
    paymentId = createPaymentId(),
    timingArgs = createStrictFulfillTimingArgs(),
  }: {
    withRemainingAccounts: boolean;
    paymentId?: Buffer;
    timingArgs?: ReturnType<typeof createStrictFulfillTimingArgs>;
  }) => {
    const strictArgs = createStrictFulfillArgs(
      paymentId,
      DEPOSIT_AMOUNT,
      timingArgs
    );
    const builder = fulfillmentProgram.methods
      .strictFulfillV2(...strictArgs)
      .accountsPartial({
        protocolConfig,
        settler: settler.publicKey,
        payer: settler.publicKey,
        fromAta: transferHookSettlerAta,
        toAta: transferHookToAta,
        to: to.publicKey,
        mint: transferHookMint,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([settler]);

    if (withRemainingAccounts) {
      builder.remainingAccounts(
        buildTransferHookRemainingAccounts(transferHookExtraAccountMetaList)
      );
    }

    return builder.rpc();
  };

  const expectMissingTransferHookAccountsFailure = async (
    action: () => Promise<unknown>
  ) => {
    const settlerBefore = await splGetAccount(
      provider.connection,
      transferHookSettlerAta,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const toBefore = await splGetAccount(
      provider.connection,
      transferHookToAta,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );

    try {
      await action();
      expect.fail("Should have failed without TransferHook accounts");
    } catch (err: any) {
      const message = String(err?.message ?? err?.toString?.() ?? err);
      // 0x7dc8348c is the transfer hook interface's IncorrectAccount, raised when the hook program
      // or its extra accounts are missing from remaining_accounts.
      expect(message).to.match(
        /IncorrectAccount|Incorrect account provided|0x7dc8348c|missing|required by the instruction|unknown account|not enough account keys/i
      );
    }

    const settlerAfter = await splGetAccount(
      provider.connection,
      transferHookSettlerAta,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const toAfter = await splGetAccount(
      provider.connection,
      transferHookToAta,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );

    expect(settlerAfter.amount.toString()).to.equal(
      settlerBefore.amount.toString()
    );
    expect(toAfter.amount.toString()).to.equal(toBefore.amount.toString());
  };

  const findEventPayload = async (
    signature: string,
    eventDiscriminator: Buffer
  ): Promise<Buffer> => {
    // Localnet can lag for `getTransaction`; confirm first and retry with
    // `confirmed` + `finalized` before asserting.
    await provider.connection.confirmTransaction(signature, "confirmed");

    let tx = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      tx = await provider.connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (tx === null) {
        tx = await provider.connection.getTransaction(signature, {
          commitment: "finalized",
          maxSupportedTransactionVersion: 0,
        });
      }
      if (tx !== null) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    expect(
      tx,
      `Transaction ${signature} was not available after retries`
    ).to.not.equal(null);

    const found = emittedEvents(fulfillmentProgram.programId, tx!).filter(
      (data) => data.subarray(0, 8).equals(eventDiscriminator)
    );
    expect(found.length, "events with this discriminator").to.equal(1);
    return found[0]!.subarray(8);
  };

  const readU64Le = (payload: Buffer, offset: number): anchor.BN =>
    new anchor.BN(payload.subarray(offset, offset + 8), "le");

  const decodeFulfilledEvent = (payload: Buffer) => {
    return {
      quoteHash: payload.subarray(0, 32),
      to: new PublicKey(payload.subarray(32, 64)),
      token: new PublicKey(payload.subarray(64, 96)),
      amount: readU64Le(payload, 96),
      settler: new PublicKey(payload.subarray(104, 136)),
    };
  };

  const decodeStrictFulfilledEvent = (payload: Buffer) => {
    return {
      quoteHash: payload.subarray(0, 32),
      to: new PublicKey(payload.subarray(32, 64)),
      token: new PublicKey(payload.subarray(64, 96)),
      amount: readU64Le(payload, 96),
      nonce: readU64Le(payload, 104),
      issuedAt: readU64Le(payload, 112),
      deadline: readU64Le(payload, 120),
      settler: new PublicKey(payload.subarray(128, 160)),
    };
  };

  it("6.1. Should fulfill a payment with replay protection", async () => {
    const paymentId = createPaymentId();
    const timingArgs = createStrictFulfillTimingArgs();
    const settlerBefore = await getAccount(provider.connection, settlerAta);
    const toBefore = await getAccount(provider.connection, toAta);

    await runStrictFulfill({ paymentId, timingArgs });

    const settlerAfter = await getAccount(provider.connection, settlerAta);
    const toAfter = await getAccount(provider.connection, toAta);

    expect(settlerAfter.amount.toString()).to.equal(
      new anchor.BN(settlerBefore.amount.toString())
        .sub(DEPOSIT_AMOUNT)
        .toString()
    );
    expect(toAfter.amount.toString()).to.equal(
      new anchor.BN(toBefore.amount.toString()).add(DEPOSIT_AMOUNT).toString()
    );
  });

  it("6.2. Should fail fulfillment after deadline", async () => {
    const paymentId = createPaymentId();
    const slot = await provider.connection.getSlot("confirmed");
    const chainNow =
      (await provider.connection.getBlockTime(slot)) ??
      Math.floor(Date.now() / 1000);
    const issuedAt = chainNow - Math.floor(REPLAY_HORIZON_SECS / 2);
    const timingArgs = {
      issuedAt: new anchor.BN(issuedAt),
      deadline: new anchor.BN(issuedAt + 1),
    };

    try {
      await runStrictFulfill({ paymentId, timingArgs });
      expect.fail("Should have failed with DeadlineExpired");
    } catch (err: any) {
      expect(err.error.errorCode.code).to.equal("DeadlineExpired");
    }
  });

  it("6.3. Should fail fulfillment with invalid accounts", async () => {
    const paymentId = createPaymentId();
    const timingArgs = createStrictFulfillTimingArgs();
    const wrongSettler = await generateFundedKeypair();

    // Wrong from_ata owner
    try {
      await runStrictFulfill({
        paymentId,
        timingArgs,
        settlerSigner: wrongSettler,
        fromAta: settlerAta,
      });
      expect.fail("Should have failed with InvalidAuthority");
    } catch (err: any) {
      // Accept either our custom error or Anchor's constraint error
      const errorCode = err.error.errorCode.code;
      expect(
        [
          "InvalidAuthority",
          "ConstraintTokenOwner",
          "ConstraintAssociated",
        ].includes(errorCode)
      ).to.be.true;
    }
  });

  it("6.4. Should init recipient ATA when missing using distinct payer", async () => {
    const distinctPayer = await generateFundedKeypair();
    const freshRecipient = await generateFundedKeypair();
    const timingArgs = createStrictFulfillTimingArgs();

    // Ensure settler has tokens; reuse existing settlerAta
    const topUpTx = new Transaction().add(
      createTransferInstruction(
        authorityTokenAccount,
        settlerAta,
        provider.wallet.publicKey,
        BigInt(50_000_000)
      )
    );
    await sendAndConfirmTransaction(provider.connection, topUpTx, [
      provider.wallet.payer!,
    ]);

    // Compute recipient ATA but do not create it
    const freshRecipientAta = await getAssociatedTokenAddress(
      mint,
      freshRecipient.publicKey,
      true
    );

    const paymentId = createPaymentId();
    const payerLamportsBefore = await provider.connection.getBalance(
      distinctPayer.publicKey
    );

    await runStrictFulfill({
      paymentId,
      timingArgs,
      payerSigner: distinctPayer,
      recipient: freshRecipient,
      recipientAta: freshRecipientAta,
    });

    const freshAfter = await getAccount(provider.connection, freshRecipientAta);
    const payerLamportsAfter = await provider.connection.getBalance(
      distinctPayer.publicKey
    );

    expect(freshAfter.amount.toString()).to.equal(DEPOSIT_AMOUNT.toString());
    expect(freshAfter.owner.toBase58()).to.equal(
      freshRecipient.publicKey.toBase58()
    );
    expect(freshAfter.mint.toBase58()).to.equal(mint.toBase58());
    expect(payerLamportsAfter).to.be.lessThan(payerLamportsBefore);

    // This call has a fee payer that is not the settler, so it can tell which of them the marker is
    // keyed on: the settler signs the transfer and owns the marker, the payer only pays rent.
    expect(
      await provider.connection.getAccountInfo(
        deriveStrictFulfillment(paymentId, settler.publicKey)
      ),
      "marker at (quote, settler)"
    ).to.not.be.null;
    expect(
      await provider.connection.getAccountInfo(
        deriveStrictFulfillment(paymentId, distinctPayer.publicKey)
      ),
      "no marker at (quote, payer)"
    ).to.be.null;
  });

  describe("6.5. Replay Protection", () => {
    it("6.5.1. Should fulfill strict path without a nonce argument", async () => {
      const paymentId = createPaymentId();
      const timingArgs = createStrictFulfillTimingArgs();
      const settlerBefore = await getAccount(provider.connection, settlerAta);
      const toBefore = await getAccount(provider.connection, toAta);

      await runStrictFulfill({ paymentId, timingArgs });

      const settlerAfter = await getAccount(provider.connection, settlerAta);
      const toAfter = await getAccount(provider.connection, toAta);

      expect(settlerAfter.amount.toString()).to.equal(
        new anchor.BN(settlerBefore.amount.toString())
          .sub(DEPOSIT_AMOUNT)
          .toString()
      );
      expect(toAfter.amount.toString()).to.equal(
        new anchor.BN(toBefore.amount.toString()).add(DEPOSIT_AMOUNT).toString()
      );
    });

    it("6.5.1a. Should reject a second strict fulfill of the same quote by the same settler at any issued_at", async () => {
      const paymentId = createPaymentId();

      await runStrictFulfill({
        paymentId,
        timingArgs: createStrictFulfillTimingArgs(),
      });

      try {
        // Later timing arguments. Only the per-(quote, settler) marker stands in the way.
        await runStrictFulfill({
          paymentId,
          timingArgs: createStrictFulfillTimingArgs(),
        });
        expect.fail("Should have failed with AlreadyFulfilled");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("AlreadyFulfilled");
      }
    });

    it("6.5.3. Should let one settler strict-fulfill two different quotes with identical timing arguments", async () => {
      // There is no nonce to collide on: two different quotes from one settler share nothing but
      // the settler, and the marker is per (quote, settler).
      const now = Math.floor(Date.now() / 1000);
      const timingArgs = {
        issuedAt: new anchor.BN(now - 5),
        deadline: new anchor.BN(now + 30),
      };

      await runStrictFulfill({ paymentId: createPaymentId(), timingArgs });
      await runStrictFulfill({ paymentId: createPaymentId(), timingArgs });
    });

    it("6.5.5. Should reject future transaction", async () => {
      const now = Math.floor(Date.now() / 1000);
      const timingArgs = {
        issuedAt: new anchor.BN(now + 30),
        deadline: new anchor.BN(now + 60),
      };

      try {
        await runStrictFulfill({ timingArgs });
        expect.fail("Should have failed with FutureTransaction");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("FutureTransaction");
      }
    });

    it("6.5.6. Should reject expired transaction", async () => {
      const now = Math.floor(Date.now() / 1000);
      // issued_at is beyond the replay horizon so now > issued_at + 128,
      // but deadline is in the future so the deadline check passes first.
      const issuedAt = new anchor.BN(now - (REPLAY_HORIZON_SECS + 10));
      const timingArgs = {
        issuedAt,
        deadline: new anchor.BN(now + 30),
      };

      try {
        await runStrictFulfill({ timingArgs });
        expect.fail("Should have failed with ExpiredTransaction");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("ExpiredTransaction");
      }
    });

    it("6.5.7. Should reject deadline too far in future", async () => {
      const now = Math.floor(Date.now() / 1000);
      const issuedAt = new anchor.BN(now - 5);
      const timingArgs = {
        issuedAt,
        deadline: new anchor.BN(issuedAt.toNumber() + REPLAY_HORIZON_SECS + 1),
      };

      try {
        await runStrictFulfill({ timingArgs });
        expect.fail("Should have failed with DeadlineTooFarInFuture");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("DeadlineTooFarInFuture");
      }
    });

    it("6.5.8. Should reject deadline before issued_at", async () => {
      const now = Math.floor(Date.now() / 1000);
      // Both values in the future so now <= deadline passes, but deadline < issued_at fails
      const timingArgs = {
        issuedAt: new anchor.BN(now + 60),
        deadline: new anchor.BN(now + 30),
      };

      try {
        await runStrictFulfill({ timingArgs });
        expect.fail("Should have failed with InconsistentTimestamps");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InconsistentTimestamps");
      }
    });

    it("6.5.10b. Should let a different settler strict-fulfill the same quote (marker is per settler)", async () => {
      const settler2 = await generateFundedKeypair();
      const settler2Ata = await getOrCreateAssociatedTokenAccount(
        mint,
        settler2.publicKey
      );
      const fundTx = new Transaction().add(
        createTransferInstruction(
          authorityTokenAccount,
          settler2Ata,
          provider.wallet.publicKey,
          BigInt(100_000_000)
        )
      );
      await sendAndConfirmTransaction(provider.connection, fundTx, [
        provider.wallet.payer!,
      ]);

      const paymentId = createPaymentId();
      const settler1Marker = deriveStrictFulfillment(
        paymentId,
        settler.publicKey
      );
      const settler2Marker = deriveStrictFulfillment(
        paymentId,
        settler2.publicKey
      );
      expect(settler1Marker.toBase58()).to.not.equal(settler2Marker.toBase58());

      // Settler A strict-fulfills the quote. Settler B fulfilling the same quote is a separate
      // (quote, settler) pair, so it is not blocked; each pays from its own funds.
      await runStrictFulfill({
        paymentId,
        timingArgs: createStrictFulfillTimingArgs(),
      });
      await runStrictFulfill({
        paymentId,
        timingArgs: createStrictFulfillTimingArgs(),
        settlerSigner: settler2,
        payerSigner: settler2,
        fromAta: settler2Ata,
      });

      expect(await provider.connection.getAccountInfo(settler1Marker)).to.not.be
        .null;
      expect(await provider.connection.getAccountInfo(settler2Marker)).to.not.be
        .null;
    });

    it("6.5.10c. Should not let another account block the assigned settler by striking first", async () => {
      const settler2 = await generateFundedKeypair();
      // The attacker pays with a token it issues itself, to a recipient it controls: the near-free
      // variant, which needs no funds of the victim's and no allowlisted mint.
      const attackerMint = await createMint(
        provider.connection,
        provider.wallet.payer!,
        settler2.publicKey,
        null,
        MINT_DECIMALS
      );
      const attackerAta = await getOrCreateAssociatedTokenAccount(
        attackerMint,
        settler2.publicKey
      );
      await mintTo(
        provider.connection,
        provider.wallet.payer!,
        attackerMint,
        attackerAta,
        settler2,
        BigInt(1)
      );
      const attackerRecipient = await generateFundedKeypair();
      const attackerRecipientAta = await getAssociatedTokenAddress(
        attackerMint,
        attackerRecipient.publicKey,
        true
      );
      const attackerStrikes = (paymentId: Buffer) =>
        runStrictFulfill({
          paymentId,
          amount: new anchor.BN(1),
          timingArgs: createStrictFulfillTimingArgs(),
          settlerSigner: settler2,
          payerSigner: settler2,
          fromAta: attackerAta,
          mintKey: attackerMint,
          recipient: attackerRecipient,
          recipientAta: attackerRecipientAta,
        });

      // The quote hash is public before the destination fulfill, so an attacker can strict-fulfill
      // it first. With a marker per (quote, settler) that burns only the attacker's own slot.
      const paymentId = createPaymentId();
      await attackerStrikes(paymentId);

      // The assigned settler is not blocked ...
      await runStrictFulfill({
        paymentId,
        timingArgs: createStrictFulfillTimingArgs(),
      });

      // ... and the attacker cannot repeat it: its own marker for this quote is already set.
      try {
        await attackerStrikes(paymentId);
        expect.fail("Should have failed with AlreadyFulfilled");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("AlreadyFulfilled");
      }
    });

    it("6.5.12. Should emit StrictFulfilled event with strict fields", async () => {
      const now = Math.floor(Date.now() / 1000);
      const paymentId = createPaymentId();
      const timingArgs = {
        issuedAt: new anchor.BN(now - 5),
        deadline: new anchor.BN(now + 30),
      };

      // A payer that is not the settler, so the event shows which of them it names.
      const { txSig } = await runStrictFulfill({
        paymentId,
        timingArgs,
        payerSigner: await generateFundedKeypair(),
      });
      const payload = await findEventPayload(
        txSig,
        STRICT_FULFILLED_EVENT_DISCRIMINATOR
      );
      const event = decodeStrictFulfilledEvent(payload);

      expect(event.quoteHash.equals(paymentId)).to.equal(true);
      expect(event.to.toBase58()).to.equal(to.publicKey.toBase58());
      expect(event.token.toBase58()).to.equal(mint.toBase58());
      expect(event.amount.toString()).to.equal(DEPOSIT_AMOUNT.toString());
      // strict_fulfill_v2 takes no nonce; the event keeps the field and reports 0.
      expect(event.nonce.toString()).to.equal("0");
      expect(event.issuedAt.toString()).to.equal(
        timingArgs.issuedAt.toString()
      );
      expect(event.deadline.toString()).to.equal(
        timingArgs.deadline.toString()
      );
      expect(event.settler.toBase58()).to.equal(settler.publicKey.toBase58());
    });

    it("6.5.13. Should emit Fulfilled event for non-strict fulfill", async () => {
      const paymentId = createPaymentId();
      const settlerBalance = new anchor.BN(
        (await getAccount(provider.connection, settlerAta)).amount.toString()
      );

      if (settlerBalance.lt(DEPOSIT_AMOUNT)) {
        const topUpTx = new Transaction().add(
          createTransferInstruction(
            authorityTokenAccount,
            settlerAta,
            provider.wallet.publicKey,
            BigInt(DEPOSIT_AMOUNT.mul(new anchor.BN(4)).toString())
          )
        );
        await sendAndConfirmTransaction(provider.connection, topUpTx, [
          provider.wallet.payer!,
        ]);
      }

      const payer = await generateFundedKeypair();
      const txSig = await fulfillmentProgram.methods
        .fulfill(Array.from(paymentId), DEPOSIT_AMOUNT)
        .accountsPartial({
          protocolConfig,
          settler: settler.publicKey,
          payer: payer.publicKey,
          fromAta: settlerAta,
          toAta,
          to: to.publicKey,
          mint,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([settler, payer])
        .rpc();

      const payload = await findEventPayload(
        txSig,
        FULFILLED_EVENT_DISCRIMINATOR
      );
      const event = decodeFulfilledEvent(payload);

      expect(event.quoteHash.equals(paymentId)).to.equal(true);
      expect(event.to.toBase58()).to.equal(to.publicKey.toBase58());
      expect(event.token.toBase58()).to.equal(mint.toBase58());
      expect(event.amount.toString()).to.equal(DEPOSIT_AMOUNT.toString());
      expect(event.settler.toBase58()).to.equal(settler.publicKey.toBase58());
    });

    for (const fixture of [
      {
        name: "quote-only",
        quote: Buffer.alloc(32, 0xab),
        settlerScoped: false,
      },
      {
        name: "settler-scoped",
        quote: Buffer.alloc(32, 0xac),
        settlerScoped: true,
      },
    ]) {
      it(`6.5.14. Refuses a prior fulfillment with a ${fixture.name} marker`, async () => {
        const seeds = [Buffer.from("strict_fulfilled"), fixture.quote];
        if (fixture.settlerScoped)
          seeds.push(Buffer.from(settler.publicKey.toBytes()));
        const [previousMarker] = PublicKey.findProgramAddressSync(
          seeds,
          TEST_PREDECESSOR_PROXY
        );
        const previousAccount = await provider.connection.getAccountInfo(
          previousMarker
        );
        expect(previousAccount?.owner.equals(TEST_PREDECESSOR_PROXY)).to.equal(
          true
        );
        const currentMarker = deriveStrictFulfillment(
          fixture.quote,
          settler.publicKey
        );
        expect(await provider.connection.getAccountInfo(currentMarker)).to.be
          .null;
        const fromBefore = await getAccount(provider.connection, settlerAta);
        const toBefore = await getAccount(provider.connection, toAta);

        let failure: any;
        try {
          await runStrictFulfill({ paymentId: fixture.quote });
        } catch (err: any) {
          failure = err;
        }
        expect(failure?.error?.errorCode?.code).to.equal("AlreadyFulfilled");
        const fromAfter = await getAccount(provider.connection, settlerAta);
        const toAfter = await getAccount(provider.connection, toAta);
        expect(fromAfter.amount).to.equal(fromBefore.amount);
        expect(toAfter.amount).to.equal(toBefore.amount);
        expect(await provider.connection.getAccountInfo(currentMarker)).to.be
          .null;
      });
    }

    it("6.5.15. Should not let prefunding the legacy marker address block a quote", async () => {
      // Anyone can send lamports to any address. A prefunded legacy address is system owned with no
      // data, so it must not count as a set marker.
      const paymentId = createPaymentId();
      const legacyMarker = PublicKey.findProgramAddressSync(
        [Buffer.from("strict_fulfilled"), paymentId],
        TEST_PREDECESSOR_PROXY
      )[0];
      const prefund = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: provider.wallet.publicKey,
          toPubkey: legacyMarker,
          lamports: 1_000_000,
        })
      );
      await sendAndConfirmTransaction(provider.connection, prefund, [
        provider.wallet.payer!,
      ]);
      expect(await provider.connection.getBalance(legacyMarker)).to.equal(
        1_000_000
      );

      await runStrictFulfill({
        paymentId,
        timingArgs: createStrictFulfillTimingArgs(),
      });
    });

    it("6.5.15b. Should create a strict fulfillment marker at a prefunded address", async () => {
      const paymentId = createPaymentId();
      const marker = deriveStrictFulfillment(paymentId, settler.publicKey);
      await sendAndConfirmTransaction(
        provider.connection,
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: provider.wallet.publicKey,
            toPubkey: marker,
            // Below the marker's rent, so creating it also tops the address up.
            lamports:
              await provider.connection.getMinimumBalanceForRentExemption(0),
          })
        ),
        [provider.wallet.payer!]
      );
      await runStrictFulfill({ paymentId });
      expect(
        (await provider.connection.getAccountInfo(marker))?.owner.toBase58()
      ).to.equal(fulfillmentProgram.programId.toBase58());
    });

    for (const fixture of [
      {
        name: "foreign-owned data",
        byte: 0xad,
        owner: SystemProgram.programId,
        size: 9,
      },
      {
        name: "empty predecessor account",
        byte: 0xae,
        owner: TEST_PREDECESSOR_PROXY,
        size: 0,
      },
    ]) {
      it(`6.5.15. Allows fulfillment with a legacy address containing ${fixture.name}`, async () => {
        const paymentId = Buffer.alloc(32, fixture.byte);
        const [marker] = PublicKey.findProgramAddressSync(
          [Buffer.from("strict_fulfilled"), paymentId],
          TEST_PREDECESSOR_PROXY
        );
        const account = await provider.connection.getAccountInfo(marker);
        expect(account?.owner.equals(fixture.owner)).to.equal(true);
        expect(account?.data.length).to.equal(fixture.size);
        await runStrictFulfill({ paymentId });
        expect(
          await provider.connection.getAccountInfo(
            deriveStrictFulfillment(paymentId, settler.publicKey)
          )
        ).not.to.be.null;
      });
    }

    it("6.5.16. Should refuse a call built for the removed strict_fulfill and move nothing", async () => {
      // A settler build that still sends the old instruction: the old 8-byte discriminator, the
      // nonce in the data, and the replay bucket in the account list. The program no longer has
      // that instruction, so it must fail as an unknown instruction, never be read as
      // strict_fulfill_v2 with shifted arguments.
      const paymentId = createPaymentId();
      const now = Math.floor(Date.now() / 1000);
      const u64 = (n: number) => new anchor.BN(n).toArrayLike(Buffer, "le", 8);
      const data = Buffer.concat([
        createHash("sha256")
          .update("global:strict_fulfill")
          .digest()
          .subarray(0, 8),
        paymentId,
        u64(1), // nonce
        u64(now - 5), // issued_at
        DEPOSIT_AMOUNT.toArrayLike(Buffer, "le", 8),
        u64(now + 30), // deadline
      ]);
      const [replayBucket] = PublicKey.findProgramAddressSync(
        [
          Buffer.from("replay"),
          settler.publicKey.toBuffer(),
          u64(0).subarray(0, 4),
        ],
        fulfillmentProgram.programId
      );
      const keys = [
        { pubkey: protocolConfig, isSigner: false, isWritable: false },
        { pubkey: settler.publicKey, isSigner: true, isWritable: false },
        { pubkey: settler.publicKey, isSigner: true, isWritable: true },
        { pubkey: replayBucket, isSigner: false, isWritable: true },
        {
          pubkey: deriveStrictFulfillment(paymentId, settler.publicKey),
          isSigner: false,
          isWritable: true,
        },
        { pubkey: settlerAta, isSigner: false, isWritable: true },
        { pubkey: toAta, isSigner: false, isWritable: true },
        { pubkey: to.publicKey, isSigner: false, isWritable: false },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        {
          pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
          isSigner: false,
          isWritable: false,
        },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ];
      const ix = new anchor.web3.TransactionInstruction({
        programId: fulfillmentProgram.programId,
        keys,
        data,
      });
      const before = await getAccount(provider.connection, toAta);

      try {
        await sendAndConfirmTransaction(
          provider.connection,
          new Transaction().add(ix),
          [settler]
        );
        expect.fail("The removed instruction must not execute");
      } catch (err: any) {
        // Anchor's InstructionFallbackNotFound (101): no instruction has that discriminator.
        expect(String(err?.message ?? err)).to.match(
          /0x65|custom program error: 101|InstructionFallbackNotFound/
        );
      }

      const after = await getAccount(provider.connection, toAta);
      expect(after.amount.toString()).to.equal(before.amount.toString());
      expect(
        await provider.connection.getAccountInfo(
          deriveStrictFulfillment(paymentId, settler.publicKey)
        )
      ).to.equal(null);
    });
  });

  describe("6.6. RBAC + Pause", () => {
    it("6.6.1. Should fulfill without replay protection", async () => {
      const paymentId = createPaymentId();

      const settlerBefore = await getAccount(provider.connection, settlerAta);
      const toBefore = await getAccount(provider.connection, toAta);

      await fulfillmentProgram.methods
        .fulfill(Array.from(paymentId), DEPOSIT_AMOUNT)
        .accountsPartial({
          protocolConfig,
          settler: settler.publicKey,
          payer: settler.publicKey,
          fromAta: settlerAta,
          toAta,
          to: to.publicKey,
          mint,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([settler])
        .rpc();

      // Same payment ID should be allowed again (no replay protection).
      await fulfillmentProgram.methods
        .fulfill(Array.from(paymentId), DEPOSIT_AMOUNT)
        .accountsPartial({
          protocolConfig,
          settler: settler.publicKey,
          payer: settler.publicKey,
          fromAta: settlerAta,
          toAta,
          to: to.publicKey,
          mint,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([settler])
        .rpc();

      const settlerAfter = await getAccount(provider.connection, settlerAta);
      const toAfter = await getAccount(provider.connection, toAta);

      expect(settlerAfter.amount.toString()).to.equal(
        new anchor.BN(settlerBefore.amount.toString())
          .sub(DEPOSIT_AMOUNT.mul(new anchor.BN(2)))
          .toString()
      );
      expect(toAfter.amount.toString()).to.equal(
        new anchor.BN(toBefore.amount.toString())
          .add(DEPOSIT_AMOUNT.mul(new anchor.BN(2)))
          .toString()
      );
    });

    it("6.6.2. Should block fulfill while paused (no ATA init side effects)", async () => {
      await fundPauser(provider);

      await fulfillmentProgram.methods
        .pause()
        .accountsPartial({
          pauser: pauserKeypair.publicKey,
          protocolConfig,
        })
        .signers([pauserKeypair])
        .rpc();

      const distinctPayer = await generateFundedKeypair();
      const freshRecipient = await generateFundedKeypair();
      const paymentId = createPaymentId();

      const missingRecipientAta = await getAssociatedTokenAddress(
        mint,
        freshRecipient.publicKey,
        true
      );

      // Ensure ATA is missing before the tx.
      const ataBefore = await provider.connection.getAccountInfo(
        missingRecipientAta
      );
      expect(ataBefore).to.equal(null);

      try {
        await fulfillmentProgram.methods
          .fulfill(Array.from(paymentId), DEPOSIT_AMOUNT)
          .accountsPartial({
            protocolConfig,
            settler: settler.publicKey,
            payer: distinctPayer.publicKey,
            fromAta: settlerAta,
            toAta: missingRecipientAta,
            to: freshRecipient.publicKey,
            mint,
            tokenProgram: TOKEN_PROGRAM_ID,
            associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([settler, distinctPayer])
          .rpc();

        expect.fail("Should have failed with ProtocolPaused");
      } catch (err: any) {
        expect(err.error?.errorCode?.code).to.equal("ProtocolPaused");
      }

      // ATA should still be missing (hard pause = no init side effects).
      const ataAfter = await provider.connection.getAccountInfo(
        missingRecipientAta
      );
      expect(ataAfter).to.equal(null);

      await fulfillmentProgram.methods
        .unpause()
        .accountsPartial({
          defaultAdmin: provider.wallet.publicKey,
          protocolConfig,
        })
        .rpc();
    });

    it("6.6.3. Should block strict_fulfill_v2 while paused (no marker init side effects)", async () => {
      await fundPauser(provider);

      await fulfillmentProgram.methods
        .pause()
        .accountsPartial({
          pauser: pauserKeypair.publicKey,
          protocolConfig,
        })
        .signers([pauserKeypair])
        .rpc();

      const paymentId = createPaymentId();
      const timingArgs = createStrictFulfillTimingArgs();
      const strictArgs = createStrictFulfillArgs(
        paymentId,
        DEPOSIT_AMOUNT,
        timingArgs
      );

      // Ensure the strict-fulfillment marker is missing before the tx.
      const marker = deriveStrictFulfillment(paymentId, settler.publicKey);
      const markerBefore = await provider.connection.getAccountInfo(marker);
      expect(markerBefore).to.equal(null);

      try {
        await fulfillmentProgram.methods
          .strictFulfillV2(...strictArgs)
          .accountsPartial({
            protocolConfig,
            settler: settler.publicKey,
            payer: settler.publicKey,
            fromAta: settlerAta,
            toAta,
            to: to.publicKey,
            mint,
            tokenProgram: TOKEN_PROGRAM_ID,
            associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([settler])
          .rpc();
        expect.fail("Should have failed with ProtocolPaused");
      } catch (err: any) {
        expect(err.error?.errorCode?.code).to.equal("ProtocolPaused");
      }

      // The marker should still be missing (hard pause = no init side effects).
      const markerAfter = await provider.connection.getAccountInfo(marker);
      expect(markerAfter).to.equal(null);

      await fulfillmentProgram.methods
        .unpause()
        .accountsPartial({
          defaultAdmin: provider.wallet.publicKey,
          protocolConfig,
        })
        .rpc();
    });

    it("6.6.4. Should enforce admin transfer delay and new admin", async () => {
      await fundSecondaryAdmin(provider);

      await fulfillmentProgram.methods
        .setDefaultAdminDelaySeconds(1)
        .accountsPartial({
          defaultAdmin: provider.wallet.publicKey,
          protocolConfig,
        })
        .rpc();

      await fulfillmentProgram.methods
        .beginDefaultAdminTransfer(secondaryAdminKeypair.publicKey)
        .accountsPartial({
          defaultAdmin: provider.wallet.publicKey,
          protocolConfig,
        })
        .rpc();

      // Cannot accept immediately (delay not elapsed).
      try {
        await fulfillmentProgram.methods
          .acceptDefaultAdminTransfer()
          .accountsPartial({
            pendingAdmin: secondaryAdminKeypair.publicKey,
            protocolConfig,
          })
          .signers([secondaryAdminKeypair])
          .rpc();
        expect.fail("Should have failed with AdminTransferNotReady");
      } catch (err: any) {
        expect(err.error?.errorCode?.code).to.equal("AdminTransferNotReady");
      }

      // A pending admin has no pause or unpause power.
      await expectUnauthorized(
        fulfillmentProgram.methods
          .pause()
          .accountsPartial({
            pauser: secondaryAdminKeypair.publicKey,
            protocolConfig,
          })
          .signers([secondaryAdminKeypair])
          .rpc()
      );
      await expectUnauthorized(
        fulfillmentProgram.methods
          .unpause()
          .accountsPartial({
            defaultAdmin: secondaryAdminKeypair.publicKey,
            protocolConfig,
          })
          .signers([secondaryAdminKeypair])
          .rpc()
      );

      await new Promise((resolve) => setTimeout(resolve, 2_000));

      await fulfillmentProgram.methods
        .acceptDefaultAdminTransfer()
        .accountsPartial({
          pendingAdmin: secondaryAdminKeypair.publicKey,
          protocolConfig,
        })
        .signers([secondaryAdminKeypair])
        .rpc();

      const configAfter = await fulfillmentProgram.account.protocolConfig.fetch(
        protocolConfig
      );
      expect(configAfter.defaultAdmin.toBase58()).to.equal(
        secondaryAdminKeypair.publicKey.toBase58()
      );

      // Old admin can no longer change pauser.
      try {
        await fulfillmentProgram.methods
          .setPauser(secondaryAdminKeypair.publicKey)
          .accountsPartial({
            defaultAdmin: provider.wallet.publicKey,
            protocolConfig,
          })
          .rpc();
        expect.fail("Should have failed with Unauthorized");
      } catch (err: any) {
        expect(err.error?.errorCode?.code).to.equal("Unauthorized");
      }

      // Old admin can no longer pause.
      await expectUnauthorized(
        fulfillmentProgram.methods
          .pause()
          .accountsPartial({
            pauser: provider.wallet.publicKey,
            protocolConfig,
          })
          .rpc()
      );

      // New admin can change pauser.
      await fulfillmentProgram.methods
        .setPauser(secondaryAdminKeypair.publicKey)
        .accountsPartial({
          defaultAdmin: secondaryAdminKeypair.publicKey,
          protocolConfig,
        })
        .signers([secondaryAdminKeypair])
        .rpc();

      // Cleanup: restore delay, admin, and pauser to keep later suites stable.
      await fulfillmentProgram.methods
        .setDefaultAdminDelaySeconds(0)
        .accountsPartial({
          defaultAdmin: secondaryAdminKeypair.publicKey,
          protocolConfig,
        })
        .signers([secondaryAdminKeypair])
        .rpc();

      await fulfillmentProgram.methods
        .beginDefaultAdminTransfer(provider.wallet.publicKey)
        .accountsPartial({
          defaultAdmin: secondaryAdminKeypair.publicKey,
          protocolConfig,
        })
        .signers([secondaryAdminKeypair])
        .rpc();

      await fulfillmentProgram.methods
        .acceptDefaultAdminTransfer()
        .accountsPartial({
          pendingAdmin: provider.wallet.publicKey,
          protocolConfig,
        })
        .rpc();

      await fulfillmentProgram.methods
        .setPauser(pauserKeypair.publicKey)
        .accountsPartial({
          defaultAdmin: provider.wallet.publicKey,
          protocolConfig,
        })
        .rpc();
    });

    const beginTransfer = (newAdmin: PublicKey) =>
      fulfillmentProgram.methods
        .beginDefaultAdminTransfer(newAdmin)
        .accountsPartial({
          defaultAdmin: provider.wallet.publicKey,
          protocolConfig,
        })
        .rpc();

    const acceptTransfer = (nominee: Keypair) =>
      fulfillmentProgram.methods
        .acceptDefaultAdminTransfer()
        .accountsPartial({ pendingAdmin: nominee.publicKey, protocolConfig })
        .signers([nominee])
        .rpc();

    const cancelTransfer = (signer: PublicKey, signers: Keypair[] = []) =>
      fulfillmentProgram.methods
        .cancelDefaultAdminTransfer()
        .accountsPartial({ defaultAdmin: signer, protocolConfig })
        .signers(signers)
        .rpc();

    const setAdminDelay = (seconds: number) =>
      fulfillmentProgram.methods
        .setDefaultAdminDelaySeconds(seconds)
        .accountsPartial({
          defaultAdmin: provider.wallet.publicKey,
          protocolConfig,
        })
        .rpc();

    // The nomination is gone, the admin is unchanged, and the event names the dropped nominee.
    const expectCanceled = async (signature: string, nominee: PublicKey) => {
      const event = await findProgramEvent(
        fulfillmentProgram,
        signature,
        "defaultAdminTransferCanceled"
      );
      expect(event.currentAdmin.toBase58()).to.equal(
        provider.wallet.publicKey.toBase58()
      );
      expect(event.pendingAdmin.toBase58()).to.equal(nominee.toBase58());
      const config = await fulfillmentProgram.account.protocolConfig.fetch(protocolConfig);
      expect(config.pendingDefaultAdmin).to.equal(null);
      expect(config.pendingDefaultAdminAcceptAfterTs).to.equal(null);
      expect(config.defaultAdmin.toBase58()).to.equal(
        provider.wallet.publicKey.toBase58()
      );
    };

    it("6.6.5. Should drop a pending nomination on cancel", async () => {
      const nominee = await generateFundedKeypair();
      await expectAnchorError(
        cancelTransfer(provider.wallet.publicKey),
        "NoPendingAdminTransfer"
      );

      await beginTransfer(nominee.publicKey);
      await expectAnchorError(
        cancelTransfer(nominee.publicKey, [nominee]),
        "Unauthorized"
      );
      await expectCanceled(
        await cancelTransfer(provider.wallet.publicKey),
        nominee.publicKey
      );
      await expectAnchorError(acceptTransfer(nominee), "Unauthorized");
    });

    it("6.6.6. Should drop a pending nomination when the admin delay is raised", async () => {
      const nominee = await generateFundedKeypair();
      const pending = async () =>
        (
          await fulfillmentProgram.account.protocolConfig.fetch(protocolConfig)
        ).pendingDefaultAdmin?.toBase58();

      // The same or a shorter delay keeps the nomination.
      await setAdminDelay(60);
      await beginTransfer(nominee.publicKey);
      await setAdminDelay(60);
      expect(await pending()).to.equal(nominee.publicKey.toBase58());
      await setAdminDelay(0);
      expect(await pending()).to.equal(nominee.publicKey.toBase58());

      // Nominated with no delay, so only the cleared nomination stops the accept.
      await beginTransfer(nominee.publicKey);
      await expectCanceled(await setAdminDelay(60), nominee.publicKey);
      await expectAnchorError(acceptTransfer(nominee), "Unauthorized");

      await setAdminDelay(0);
    });
  });

  describe("6.9. Refused recipients and quote hashes", () => {
    const deliver = (
      strict: boolean,
      recipient: PublicKey,
      quoteHash = createPaymentId()
    ) => {
      const accounts = {
        protocolConfig,
        settler: settler.publicKey,
        payer: settler.publicKey,
        fromAta: settlerAta,
        toAta: getAssociatedTokenAddressSync(mint, recipient, true),
        to: recipient,
        mint,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      };
      const call = strict
        ? fulfillmentProgram.methods
            .strictFulfillV2(
              ...createStrictFulfillArgs(
                quoteHash,
                DEPOSIT_AMOUNT,
                createStrictFulfillTimingArgs()
              )
            )
            .accountsPartial(accounts)
        : fulfillmentProgram.methods
            .fulfill(Array.from(quoteHash), DEPOSIT_AMOUNT)
            .accountsPartial(accounts);
      return call.signers([settler]).rpc();
    };

    for (const strict of [false, true]) {
      const name = strict ? "strict_fulfill_v2" : "fulfill";

      it(`6.9.1. ${name} refuses a recipient that cannot spend`, async () => {
        const escrowConfig = await ensureProtocolInitialized(
          escrowProgram,
          provider
        );
        const before = (await getAccount(provider.connection, settlerAta))
          .amount;
        for (const recipient of [
          PublicKey.default,
          fulfillmentProgram.programId,
          protocolConfig,
          escrowConfig,
          settlerAta,
          mint,
        ]) {
          await expectAnchorError(
            deliver(strict, recipient),
            "InvalidRecipient"
          );
        }
        expect(
          (await getAccount(provider.connection, settlerAta)).amount
        ).to.equal(before);
      });

      it(`6.9.2. ${name} refuses a zero quote hash`, async () => {
        await expectAnchorError(
          deliver(strict, to.publicKey, Buffer.alloc(32)),
          "QuoteHashCannotBeEmpty"
        );
      });
    }
  });

  describe("6.7. Token-2022 TransferHook", () => {
    it("6.7.1. Should require remaining accounts for fulfill", async () => {
      const paymentId = createPaymentId();
      const toBefore = await splGetAccount(
        provider.connection,
        transferHookToAta,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      await expectMissingTransferHookAccountsFailure(async () =>
        runTransferHookFulfill({
          withRemainingAccounts: false,
          paymentId,
        })
      );

      const settlerBefore = await splGetAccount(
        provider.connection,
        transferHookSettlerAta,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      await runTransferHookFulfill({
        withRemainingAccounts: true,
        paymentId,
      });

      const settlerAfter = await splGetAccount(
        provider.connection,
        transferHookSettlerAta,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      const toAfter = await splGetAccount(
        provider.connection,
        transferHookToAta,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      expect(settlerAfter.amount.toString()).to.equal(
        (
          BigInt(settlerBefore.amount.toString()) -
          BigInt(DEPOSIT_AMOUNT.toString())
        ).toString()
      );
      expect(toAfter.amount.toString()).to.equal(DEPOSIT_AMOUNT.toString());
      expect(toAfter.amount.toString()).to.equal(
        (
          BigInt(toBefore.amount.toString()) + BigInt(DEPOSIT_AMOUNT.toString())
        ).toString()
      );
    });

    it("6.7.2. Should require remaining accounts for strict_fulfill", async () => {
      const paymentId = createPaymentId();
      const timingArgs = createStrictFulfillTimingArgs();
      const toBefore = await splGetAccount(
        provider.connection,
        transferHookToAta,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      await expectMissingTransferHookAccountsFailure(async () =>
        runTransferHookStrictFulfill({
          withRemainingAccounts: false,
          paymentId,
          timingArgs,
        })
      );

      const settlerBefore = await splGetAccount(
        provider.connection,
        transferHookSettlerAta,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      await runTransferHookStrictFulfill({
        withRemainingAccounts: true,
        paymentId,
        timingArgs,
      });

      const settlerAfter = await splGetAccount(
        provider.connection,
        transferHookSettlerAta,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      const toAfter = await splGetAccount(
        provider.connection,
        transferHookToAta,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      expect(settlerAfter.amount.toString()).to.equal(
        (
          BigInt(settlerBefore.amount.toString()) -
          BigInt(DEPOSIT_AMOUNT.toString())
        ).toString()
      );
      expect(toAfter.amount.toString()).to.equal(
        (
          BigInt(toBefore.amount.toString()) + BigInt(DEPOSIT_AMOUNT.toString())
        ).toString()
      );
    });

    it("6.7.3. Should fail when the hook's validation account is dropped", async () => {
      // Only the hook program is passed: the proxy must forward the validation PDA the hook requires,
      // so dropping it has to fail rather than reach a hook that accepts anything.
      await expectMissingTransferHookAccountsFailure(async () =>
        fulfillmentProgram.methods
          .fulfill(Array.from(createPaymentId()), DEPOSIT_AMOUNT)
          .accountsPartial({
            protocolConfig,
            settler: settler.publicKey,
            payer: settler.publicKey,
            fromAta: transferHookSettlerAta,
            toAta: transferHookToAta,
            to: to.publicKey,
            mint: transferHookMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .remainingAccounts([
            {
              pubkey: MOCK_TRANSFER_HOOK_PROGRAM_ID,
              isSigner: false,
              isWritable: false,
            },
          ])
          .signers([settler])
          .rpc()
      );
    });
  });

  describe("6.7b. Token-2022 TransferHook, long and hostile lists", () => {
    // A fresh hooked mint held by the settler, and both ways the proxy pays with it.
    const hookedPayments = async (
      options: Parameters<typeof setupTransferHookMint>[4] = {}
    ) => {
      const setup = await setupTransferHookMint(
        escrowProgram,
        provider,
        provider.wallet.payer as Keypair,
        settler,
        { skipAllowlist: true, ...options }
      );
      const toAta = await getAssociatedTokenAddress(
        setup.mint,
        to.publicKey,
        false,
        TOKEN_2022_PROGRAM_ID
      );
      const accounts = {
        protocolConfig,
        settler: settler.publicKey,
        payer: settler.publicKey,
        fromAta: setup.depositorAta,
        toAta,
        to: to.publicKey,
        mint: setup.mint,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      };
      const pay = async (
        remainingAccounts: anchor.web3.AccountMeta[],
        expected: anchor.BN
      ) => {
        const calls = [
          fulfillmentProgram.methods
            .fulfill(Array.from(createPaymentId()), DEPOSIT_AMOUNT)
            .accountsPartial(accounts),
          fulfillmentProgram.methods
            .strictFulfillV2(
              ...createStrictFulfillArgs(
                createPaymentId(),
                DEPOSIT_AMOUNT,
                createStrictFulfillTimingArgs()
              )
            )
            .accountsPartial(accounts),
        ];
        for (const call of calls) {
          const tx = await call
            .remainingAccounts(remainingAccounts)
            .preInstructions([depositComputeBudgetIx(MAX_COMPUTE_UNIT_LIMIT)])
            .transaction();
          // A new lookup table takes many slots to become usable, so only long lists use one.
          if (remainingAccounts.length > 4) {
            await sendV0WithLookupTable(tx.instructions, [settler]);
          } else {
            await provider.sendAndConfirm(tx, [settler]);
          }
        }
        const credited = await splGetAccount(
          provider.connection,
          toAta,
          undefined,
          TOKEN_2022_PROGRAM_ID
        );
        expect(credited.amount.toString()).to.equal(expected.toString());
      };
      return { ...setup, pay };
    };
    const both = DEPOSIT_AMOUNT.muln(2);

    it("6.7.4. Should pay when the hook lists 15 accounts", async () => {
      const { mint, extraAccountMetaList, pay } = await hookedPayments();
      await pay(
        await setTransferHookExtras(
          mint,
          extraAccountMetaList,
          fixedHookExtras(15)
        ),
        both
      );
    });

    it("6.7.5. Should pay with a mint that stores PermissionedBurn before TransferHook", async () => {
      const { mint, extraAccountMetaList, pay } = await hookedPayments({
        permissionedBurn: Keypair.generate().publicKey,
      });
      const data = (await provider.connection.getAccountInfo(mint))!.data;
      // The first extension entry starts after the 165 byte base and the account type.
      expect(data.readUInt16LE(166)).to.equal(28);
      await pay(buildTransferHookRemainingAccounts(extraAccountMetaList), both);
    });

    it("6.7.6. Should clear the signer flag on every account a hook list names", async () => {
      const { mint, extraAccountMetaList, pay } = await hookedPayments();
      const flagged = (pubkey: PublicKey) => ({
        pubkey,
        isSigner: true,
        isWritable: true,
      });
      // The wallet pays the transaction, so it signs, and the mock hook fails if it gets a signer.
      // The second account does not sign, so a flag the proxy kept would fail its own CPI.
      await pay(
        await setTransferHookExtras(mint, extraAccountMetaList, [
          flagged(provider.wallet.publicKey),
          flagged(Keypair.generate().publicKey),
        ]),
        both
      );
    });
  });

  // The events report `amount`, so a transfer that credits the recipient less must fail.
  describe("6.8. Token-2022 TransferFee", () => {
    const authority = () => provider.wallet.payer as Keypair;

    const feeMintWithFundedSettler = async (
      feeBasisPoints: number,
      maxFee: bigint
    ) => {
      const { mint: feeMint, authorityAta } = await setupToken2022MintAndFund(
        escrowProgram,
        provider,
        authority(),
        { skipAllowlist: true, transferFee: { feeBasisPoints, maxFee } }
      );
      const settlerFeeAta = await splGetOrCreateAssociatedTokenAccount(
        provider.connection,
        authority(),
        feeMint,
        settler.publicKey,
        false,
        undefined,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      await transferChecked(
        provider.connection,
        authority(),
        authorityAta,
        feeMint,
        settlerFeeAta.address,
        authority(),
        10n * BigInt(DEPOSIT_AMOUNT.toString()),
        MINT_DECIMALS,
        [],
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      const toFeeAta = await getAssociatedTokenAddress(
        feeMint,
        to.publicKey,
        false,
        TOKEN_2022_PROGRAM_ID
      );
      return {
        protocolConfig,
        settler: settler.publicKey,
        payer: settler.publicKey,
        fromAta: settlerFeeAta.address,
        toAta: toFeeAta,
        to: to.publicKey,
        mint: feeMint,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      };
    };

    // 6018 = 0x1792, the code a raw SendTransactionError carries when Anchor cannot parse the logs.
    const expectNonExactTransfer = async (action: () => Promise<unknown>) => {
      let err: any;
      try {
        await action();
      } catch (e) {
        err = e;
      }
      expect(err, "expected NonExactTransfer").to.exist;
      const text = [
        err.error?.errorCode?.code,
        err.message,
        ...(err.logs ?? []),
      ].join("\n");
      expect(text).to.match(/NonExactTransfer|0x1792/);
    };

    const toBalance = async (toAta: PublicKey) => {
      const info = await provider.connection.getAccountInfo(toAta);
      if (!info) return 0n;
      return (
        await splGetAccount(
          provider.connection,
          toAta,
          undefined,
          TOKEN_2022_PROGRAM_ID
        )
      ).amount;
    };

    it("6.8.1. Should reject fulfill and strict_fulfill that would credit the recipient less", async () => {
      const accounts = await feeMintWithFundedSettler(100, 1_000_000n);

      await expectNonExactTransfer(() =>
        fulfillmentProgram.methods
          .fulfill(Array.from(createPaymentId()), DEPOSIT_AMOUNT)
          .accountsPartial(accounts)
          .signers([settler])
          .rpc()
      );

      const timingArgs = createStrictFulfillTimingArgs();
      const strictArgs = createStrictFulfillArgs(
        createPaymentId(),
        DEPOSIT_AMOUNT,
        timingArgs
      );
      await expectNonExactTransfer(() =>
        fulfillmentProgram.methods
          .strictFulfillV2(...strictArgs)
          .accountsPartial(accounts)
          .signers([settler])
          .rpc()
      );

      // The revert also rolls back the strict marker, so the quote can still be fulfilled.
      const strictFulfillment = deriveStrictFulfillment(
        Buffer.from(strictArgs[0]),
        settler.publicKey
      );
      expect(await provider.connection.getAccountInfo(strictFulfillment)).to.be
        .null;
      expect(await toBalance(accounts.toAta)).to.equal(0n);
    });

    it("6.8.2. Should credit a zero fee mint exactly", async () => {
      const accounts = await feeMintWithFundedSettler(0, 0n);
      const before = await toBalance(accounts.toAta);

      await fulfillmentProgram.methods
        .fulfill(Array.from(createPaymentId()), DEPOSIT_AMOUNT)
        .accountsPartial(accounts)
        .signers([settler])
        .rpc();

      expect((await toBalance(accounts.toAta)) - before).to.equal(
        BigInt(DEPOSIT_AMOUNT.toString())
      );
    });
  });
});
