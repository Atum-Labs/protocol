import {
  anchor,
  escrowProgram,
  provider,
  DEPOSIT_SEED,
  expect,
  Keypair,
  PublicKey,
  SystemProgram,
  depositSigIx,
  refundSigIx,
  releaseSigIx,
  reserveSigIx,
  createPaymentId,
  createValidNonce,
  DEPOSIT_AMOUNT,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  generateFundedKeypair,
  setupToken2022MintAndFund,
  setupTransferHookMint,
  setupMintAndFund,
  TOKEN_PROGRAM_ID,
  buildTransferHookRemainingAccounts,
  createMessage,
  DELEGATE_CAPACITY,
  MAX_TRANSFER_SIZE,
  REPLAY_SEED,
  ESCROW_DELEGATE_SEED,
  ensureProtocolInitialized,
  getMintFeeConfigAddress,
  treasurerKeypair,
  MOCK_TRANSFER_HOOK_PROGRAM_ID,
  quoteHashFor,
  ZERO_QUOTE_HASH,
  destinationHash,
  depositComputeBudgetIx,
  MINT_DECIMALS,
  sendV0WithLookupTable,
  findProgramEvent,
  computeExpectedFeeAtoms,
  fixedHookExtras,
  setTransferHookExtras,
  MAX_COMPUTE_UNIT_LIMIT,
} from "./helpers";
import {
  AuthorityType,
  ExtensionType,
  burn,
  closeAccount,
  createEnableRequiredMemoTransfersInstruction,
  createReallocateInstruction,
  createSetTransferFeeInstruction,
  freezeAccount,
  setAuthority,
  thawAccount,
  transferCheckedWithTransferHook,
  getAssociatedTokenAddress,
  getOrCreateAssociatedTokenAccount as splGetOrCreateAssociatedTokenAccount,
  getAccount,
} from "@solana/spl-token";

describe("12 Token-2022 Integration", () => {
  let protocolConfig: PublicKey;

  before(async () => {
    protocolConfig = await ensureProtocolInitialized(escrowProgram, provider);
  });

  interface OpenDeposit {
    mint: PublicKey;
    depositor: Keypair;
    depositorAta: PublicKey;
    deposit: PublicKey;
    escrowAta: PublicKey;
    depositHash: Buffer;
    reserver: Keypair;
    releaser: Keypair;
    recipient: Keypair;
    payer: Keypair;
    tokenProgram: PublicKey;
    // A transfer hook's validation PDA and program, forwarded on every escrow transfer.
    remainingAccounts: anchor.web3.AccountMeta[];
  }

  interface CreatedDelegate {
    delegate: PublicKey;
    depositor: Keypair;
    depositorAta: PublicKey;
    payer: Keypair;
  }

  // Runs createDelegate -> deposit on an allowlisted Token-2022 mint. beforeDeposit runs after the
  // delegate exists, so a test can change on-chain state first.
  async function openDeposit(
    mint: PublicKey,
    mintFeeConfig: PublicKey,
    authorityAta: PublicKey,
    beforeDeposit?: (created: CreatedDelegate) => Promise<unknown>,
    tokenProgram = TOKEN_2022_PROGRAM_ID,
    remainingAccounts: anchor.web3.AccountMeta[] = []
  ): Promise<OpenDeposit> {
    const authority = provider.wallet.payer as Keypair;

    // Create depositor, reserver, releaser, recipient
    const depositor = await generateFundedKeypair();
    const delegateSigner = await generateFundedKeypair();
    const reserver = await generateFundedKeypair();
    const releaser = await generateFundedKeypair();
    const recipient = await generateFundedKeypair();
    const payer = await generateFundedKeypair();

    // Create depositor's ATA and fund it with Token-2022 tokens
    const depositorAta = await splGetOrCreateAssociatedTokenAccount(
      provider.connection,
      authority,
      mint,
      depositor.publicKey,
      false,
      undefined,
      undefined,
      tokenProgram
    );

    // Transfer tokens from authority to depositor. Checked, since Token-2022 rejects a plain
    // Transfer from an account with the TransferFeeAmount extension, and hook aware so a mint with
    // a transfer hook gets its extra accounts.
    await transferCheckedWithTransferHook(
      provider.connection,
      authority,
      authorityAta,
      mint,
      depositorAta.address,
      authority,
      BigInt(500_000_000), // 500 tokens
      MINT_DECIMALS,
      [],
      undefined,
      tokenProgram
    );

    // Create delegate
    const [delegate] = PublicKey.findProgramAddressSync(
      [ESCROW_DELEGATE_SEED, depositor.publicKey.toBuffer(), mint.toBuffer()],
      escrowProgram.programId
    );

    const expiration = new anchor.BN(
      Math.floor(Date.now() / 1000) + 24 * 60 * 60
    );

    await escrowProgram.methods
      .createDelegate(
        delegateSigner.publicKey,
        DELEGATE_CAPACITY,
        MAX_TRANSFER_SIZE,
        expiration
      )
      .accountsPartial({
        protocolConfig,
        authority: depositor.publicKey,
        escrowDelegate: delegate,
        authorityAta: depositorAta.address,
        mint,
        payer: payer.publicKey,
        tokenProgram: tokenProgram,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([depositor, payer])
      .rpc();

    // Create deposit
    const paymentId = createPaymentId();
    await beforeDeposit?.({
      delegate,
      depositor,
      depositorAta: depositorAta.address,
      payer,
    });

    const nonce = createValidNonce();
    const issuedAt = new anchor.BN(Math.floor(Date.now() / 1000) - 5);
    const deadline = new anchor.BN(issuedAt.toNumber() + 60);

    const depositMessage = await createMessage("deposit", [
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
    const depositHash = depositMessage;

    const depositEd25519Instruction = depositSigIx(
      delegateSigner,
      depositMessage
    );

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
    const escrowAta = await getAssociatedTokenAddress(
      mint,
      deposit,
      true,
      tokenProgram
    );

    const depositBuilder = escrowProgram.methods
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
        authorityAta: depositorAta.address,
        deposit,
        escrowAta,
        mint,
        protocolConfig,
        mintFeeConfig,
        payer: payer.publicKey,
        tokenProgram: tokenProgram,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .remainingAccounts(remainingAccounts)
      .preInstructions([
        computeBudgetIx(remainingAccounts),
        depositEd25519Instruction,
      ])
      .signers([payer]);
    // A hooked deposit exceeds the 1232-byte legacy limit and ships as v0 with a lookup table, see 12.3.
    if (remainingAccounts.length > 0) {
      await sendV0WithLookupTable(
        (
          await depositBuilder.transaction()
        ).instructions,
        [payer]
      );
    } else {
      await depositBuilder.rpc();
    }

    // Verify deposit was created
    const depositAccount = await escrowProgram.account.depositInfo.fetch(
      deposit
    );
    expect(depositAccount.depositor.toBase58()).to.equal(
      depositor.publicKey.toBase58()
    );
    expect(depositAccount.mint.toBase58()).to.equal(mint.toBase58());
    expect(depositAccount.amount.toString()).to.equal(
      DEPOSIT_AMOUNT.toString()
    );

    return {
      mint,
      depositor,
      depositorAta: depositorAta.address,
      deposit,
      escrowAta,
      depositHash,
      reserver,
      releaser,
      recipient,
      payer,
      tokenProgram,
      remainingAccounts,
    };
  }

  // The hook's validation PDA and program alone fit a legacy transaction. A longer list does not.
  function computeBudgetIx(remainingAccounts: anchor.web3.AccountMeta[]) {
    return depositComputeBudgetIx(
      remainingAccounts.length > 2 ? MAX_COMPUTE_UNIT_LIMIT : undefined
    );
  }

  async function send(
    d: OpenDeposit,
    builder: {
      transaction(): Promise<anchor.web3.Transaction>;
      rpc(): Promise<string>;
    }
  ): Promise<string> {
    if (d.remainingAccounts.length <= 2) return builder.rpc();
    return sendV0WithLookupTable((await builder.transaction()).instructions, [
      d.payer,
    ]);
  }

  async function reserveDeposit(d: OpenDeposit) {
    const reserveMessage = await createMessage("reserve", [
      d.recipient.publicKey.toBuffer(),
      d.depositHash,
      quoteHashFor(d.depositHash),
      DEPOSIT_AMOUNT.toBuffer("le", 8),
    ]);
    await escrowProgram.methods
      .reserve(
        d.recipient.publicKey,
        Array.from(quoteHashFor(d.depositHash)),
        DEPOSIT_AMOUNT
      )
      .accountsPartial({
        recipientWallet: d.recipient.publicKey,
        deposit: d.deposit,
        protocolConfig,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .preInstructions([reserveSigIx(d.reserver, reserveMessage)])
      .rpc();
  }

  function ata(
    mint: PublicKey,
    owner: PublicKey,
    tokenProgram = TOKEN_2022_PROGRAM_ID
  ) {
    return getAssociatedTokenAddress(mint, owner, true, tokenProgram);
  }

  async function balance(
    account: PublicKey,
    tokenProgram = TOKEN_2022_PROGRAM_ID
  ) {
    return (
      await getAccount(provider.connection, account, undefined, tokenProgram)
    ).amount;
  }

  // Release doesn't pre-create the recipient ATA, which checks that init_if_needed works.
  async function releaseDeposit(d: OpenDeposit): Promise<string> {
    const releaseMessage = await createMessage("release", [
      d.depositHash,
      quoteHashFor(d.depositHash),
      d.recipient.publicKey.toBuffer(),
      DEPOSIT_AMOUNT.toBuffer("le", 8),
    ]);
    const builder = escrowProgram.methods
      .release()
      .accountsPartial({
        protocolConfig,
        deposit: d.deposit,
        escrowAta: d.escrowAta,
        recipient: d.recipient.publicKey,
        recipientAta: await ata(d.mint, d.recipient.publicKey, d.tokenProgram),
        depositor: d.depositor.publicKey,
        depositorAta: d.depositorAta,
        treasurer: treasurerKeypair.publicKey,
        treasuryAta: await ata(
          d.mint,
          treasurerKeypair.publicKey,
          d.tokenProgram
        ),
        mint: d.mint,
        payer: d.payer.publicKey,
        tokenProgram: d.tokenProgram,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .remainingAccounts(d.remainingAccounts)
      .preInstructions([
        computeBudgetIx(d.remainingAccounts),
        releaseSigIx(d.releaser, releaseMessage),
      ])
      .signers([d.payer]);
    const signature = await send(d, builder);
    expect(await provider.connection.getAccountInfo(d.deposit)).to.be.null;
    return signature;
  }

  // Refunds a deposit that was never reserved, so the signed quote hash is zero.
  async function refundDeposit(d: OpenDeposit): Promise<string> {
    const refundMessage = await createMessage("refund", [
      d.depositHash,
      ZERO_QUOTE_HASH,
    ]);
    const builder = escrowProgram.methods
      .refund()
      .accountsPartial({
        protocolConfig,
        deposit: d.deposit,
        escrowAta: d.escrowAta,
        depositor: d.depositor.publicKey,
        depositorAta: d.depositorAta,
        mint: d.mint,
        payer: d.payer.publicKey,
        tokenProgram: d.tokenProgram,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .remainingAccounts(d.remainingAccounts)
      .preInstructions([
        computeBudgetIx(d.remainingAccounts),
        refundSigIx(d.releaser, refundMessage),
      ])
      .signers([d.payer]);
    const signature = await send(d, builder);
    expect(await provider.connection.getAccountInfo(d.deposit)).to.be.null;
    return signature;
  }

  // Runs the full deposit -> reserve -> release flow and asserts the recipient got the exact amount
  // (fee = 0 default).
  async function depositReserveRelease(
    mint: PublicKey,
    mintFeeConfig: PublicKey,
    authorityAta: PublicKey,
    beforeDeposit?: () => Promise<void>
  ) {
    const d = await openDeposit(
      mint,
      mintFeeConfig,
      authorityAta,
      beforeDeposit
    );
    await reserveDeposit(d);
    await releaseDeposit(d);
    expect(
      (await balance(await ata(mint, d.recipient.publicKey))).toString()
    ).to.equal(DEPOSIT_AMOUNT.toString());
  }

  // 12.1 Token-2022 happy path (deposit -> reserve -> release)
  it("12.1 Token-2022 happy path", async () => {
    // Create Token-2022 mint (no problematic extensions)
    const authority = provider.wallet.payer as Keypair;
    const { mint, mintFeeConfig, authorityAta } =
      await setupToken2022MintAndFund(escrowProgram, provider, authority);

    await depositReserveRelease(mint, mintFeeConfig!, authorityAta);
  });

  // 12.2 TransferHook fails without remaining_accounts
  it("12.2 fails deposit without TransferHook remaining_accounts", async function () {
    const authority = provider.wallet.payer as Keypair;
    const depositor = await generateFundedKeypair();
    const delegateSigner = await generateFundedKeypair();
    const reserver = await generateFundedKeypair();
    const releaser = await generateFundedKeypair();
    const payer = await generateFundedKeypair();

    // Setup TransferHook mint and fund depositor
    const { mint, mintFeeConfig, depositorAta } = await setupTransferHookMint(
      escrowProgram,
      provider,
      authority,
      depositor
    );

    // Create delegate
    const [delegate] = PublicKey.findProgramAddressSync(
      [ESCROW_DELEGATE_SEED, depositor.publicKey.toBuffer(), mint.toBuffer()],
      escrowProgram.programId
    );

    const expiration = new anchor.BN(
      Math.floor(Date.now() / 1000) + 24 * 60 * 60
    );

    await escrowProgram.methods
      .createDelegate(
        delegateSigner.publicKey,
        DELEGATE_CAPACITY,
        MAX_TRANSFER_SIZE,
        expiration
      )
      .accountsPartial({
        protocolConfig,
        authority: depositor.publicKey,
        escrowDelegate: delegate,
        authorityAta: depositorAta,
        mint,
        payer: payer.publicKey,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([depositor, payer])
      .rpc();

    // Create deposit parameters
    const paymentId = createPaymentId();
    const nonce = createValidNonce();
    const issuedAt = new anchor.BN(Math.floor(Date.now() / 1000) - 5);
    const deadline = new anchor.BN(issuedAt.toNumber() + 60);

    const depositMessage = await createMessage("deposit", [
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
    const depositHash = depositMessage;

    const depositEd25519Instruction = depositSigIx(
      delegateSigner,
      depositMessage
    );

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
    const escrowAta = await getAssociatedTokenAddress(
      mint,
      deposit,
      true,
      TOKEN_2022_PROGRAM_ID
    );

    await expectRejected(
      async () =>
        escrowProgram.methods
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
            authorityAta: depositorAta,
            deposit,
            escrowAta,
            mint,
            protocolConfig,
            mintFeeConfig: mintFeeConfig!,
            payer: payer.publicKey,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
            instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
          })
          .preInstructions([
            depositComputeBudgetIx(),
            depositEd25519Instruction,
          ])
          .signers([payer])
          .rpc(),
      MISSING_HOOK_ACCOUNT
    );
  });

  // 12.3 TransferHook succeeds with remaining_accounts
  it("12.3 TransferHook succeeds with remaining_accounts", async () => {
    const authority = provider.wallet.payer as Keypair;

    // Create depositor, reserver, releaser, payer
    const depositor = await generateFundedKeypair();
    const delegateSigner = await generateFundedKeypair();
    const reserver = await generateFundedKeypair();
    const releaser = await generateFundedKeypair();
    const payer = await generateFundedKeypair();

    // Setup Token-2022 mint with TransferHook extension
    const { mint, mintFeeConfig, depositorAta, extraAccountMetaList } =
      await setupTransferHookMint(
        escrowProgram,
        provider,
        authority,
        depositor,
        {
          initialMintAmount: 1_000_000_000n, // 1000 tokens
        }
      );

    // Create delegate
    const [delegate] = PublicKey.findProgramAddressSync(
      [ESCROW_DELEGATE_SEED, depositor.publicKey.toBuffer(), mint.toBuffer()],
      escrowProgram.programId
    );

    const expiration = new anchor.BN(
      Math.floor(Date.now() / 1000) + 24 * 60 * 60
    );

    await escrowProgram.methods
      .createDelegate(
        delegateSigner.publicKey,
        DELEGATE_CAPACITY,
        MAX_TRANSFER_SIZE,
        expiration
      )
      .accountsPartial({
        protocolConfig,
        authority: depositor.publicKey,
        escrowDelegate: delegate,
        authorityAta: depositorAta,
        mint,
        payer: payer.publicKey,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([depositor, payer])
      .rpc();

    // Create deposit with TransferHook remaining accounts
    const paymentId = createPaymentId();
    const nonce = createValidNonce();
    const issuedAt = new anchor.BN(Math.floor(Date.now() / 1000) - 5);
    const deadline = new anchor.BN(issuedAt.toNumber() + 60);

    const depositMessage = await createMessage("deposit", [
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
    const depositHash = depositMessage;

    const depositEd25519Instruction = depositSigIx(
      delegateSigner,
      depositMessage
    );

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
    const escrowAta = await getAssociatedTokenAddress(
      mint,
      deposit,
      true,
      TOKEN_2022_PROGRAM_ID
    );

    // Perform deposit WITH remaining_accounts for TransferHook
    const depositTx = await escrowProgram.methods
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
        authorityAta: depositorAta,
        deposit,
        escrowAta,
        mint,
        protocolConfig,
        mintFeeConfig: mintFeeConfig!,
        payer: payer.publicKey,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .remainingAccounts([
        {
          pubkey: extraAccountMetaList,
          isSigner: false,
          isWritable: false,
        },
        {
          pubkey: MOCK_TRANSFER_HOOK_PROGRAM_ID,
          isSigner: false,
          isWritable: false,
        },
      ])
      // A transfer-hook deposit exceeds the 1232-byte legacy limit, so it ships as a v0
      // transaction with an address lookup table, as the settler sends it.
      .preInstructions([depositComputeBudgetIx(), depositEd25519Instruction])
      .transaction();
    await sendV0WithLookupTable(depositTx.instructions, [payer]);

    // Verify deposit was created successfully
    const depositAccount = await escrowProgram.account.depositInfo.fetch(
      deposit
    );
    expect(depositAccount.depositor.toBase58()).to.equal(
      depositor.publicKey.toBase58()
    );
    expect(depositAccount.mint.toBase58()).to.equal(mint.toBase58());
    expect(depositAccount.amount.toString()).to.equal(
      DEPOSIT_AMOUNT.toString()
    );

    // Verify escrow ATA received the tokens
    const escrowAtaAccount = await getAccount(
      provider.connection,
      escrowAta,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    expect(escrowAtaAccount.amount.toString()).to.equal(
      DEPOSIT_AMOUNT.toString()
    );
  });

  function allowMint(mint: PublicKey, permanentDelegate = PublicKey.default) {
    return escrowProgram.methods
      .allowMint(permanentDelegate)
      .accountsPartial({
        tokenConfigAuthority: provider.wallet.publicKey,
        protocolConfig,
        mintAccount: mint,
        mintFeeConfig: getMintFeeConfigAddress(mint, escrowProgram.programId),
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
  }

  /** Creates a delegate record on `mint` for a new user with an empty token account. */
  async function createNewDelegate(mint: PublicKey) {
    const user = await generateFundedKeypair();
    return escrowProgram.methods
      .createDelegate(
        user.publicKey,
        DEPOSIT_AMOUNT,
        DEPOSIT_AMOUNT,
        new anchor.BN(Math.floor(Date.now() / 1000) + 3600)
      )
      .accountsPartial({
        protocolConfig,
        authority: user.publicKey,
        mint,
        mintFeeConfig: getMintFeeConfigAddress(mint, escrowProgram.programId),
        payer: user.publicKey,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();
  }

  // 6027 = 0x178b, the code a raw SendTransactionError carries when Anchor cannot parse the logs.
  async function expectTransferFeeRejected(action: () => Promise<unknown>) {
    let err: any;
    try {
      await action();
    } catch (e) {
      err = e;
    }
    expect(err, "expected TransferFeeMintNotAllowed").to.exist;
    const text = [
      err.error?.errorCode?.code,
      err.message,
      ...(err.logs ?? []),
    ].join("\n");
    expect(text).to.match(/TransferFeeMintNotAllowed|0x178b/);
  }

  // The transfer hook interface's IncorrectAccount, raised for a hook account that was not passed.
  const MISSING_HOOK_ACCOUNT = /0x7dc8348c/;

  async function expectRejected(
    action: () => Promise<unknown>,
    pattern: RegExp
  ) {
    let err: any;
    try {
      await action();
    } catch (e) {
      err = e;
    }
    expect(err, `expected ${pattern}`).to.exist;
    const text = [
      err.error?.errorCode?.code,
      err.message,
      ...(err.logs ?? []),
    ].join("\n");
    expect(text).to.match(pattern);
  }

  function transferFeeMint(feeBasisPoints: number, maxFee: bigint) {
    return setupToken2022MintAndFund(
      escrowProgram,
      provider,
      provider.wallet.payer as Keypair,
      {
        skipAllowlist: true,
        transferFee: { feeBasisPoints, maxFee },
      }
    );
  }

  // set_transfer_fee writes the fee into newer_transfer_fee for epoch + 2. The check rejects it
  // whether or not localnet has reached that epoch yet.
  async function scheduleTransferFee(
    mint: PublicKey,
    feeBasisPoints = 100,
    maxFee = 1_000_000n
  ) {
    const authority = provider.wallet.payer as Keypair;
    const tx = new anchor.web3.Transaction().add(
      createSetTransferFeeInstruction(
        mint,
        authority.publicKey,
        [],
        feeBasisPoints,
        maxFee,
        TOKEN_2022_PROGRAM_ID
      )
    );
    await provider.sendAndConfirm(tx, [authority]);
  }

  // 12.4 A transfer fee that can charge (bps and maximum fee both nonzero) is rejected on allowMint
  it("12.4 chargeable TransferFee mint rejected on allowMint", async () => {
    for (const [bps, maxFee] of [
      [100, 1_000_000n],
      [1, 1n],
    ] as const) {
      const { mint } = await transferFeeMint(bps, maxFee);
      await expectTransferFeeRejected(() => allowMint(mint));
    }

    // Scheduling a zero fee moves the active 100 bps into older_transfer_fee, which stays in force until epoch + 2
    const { mint } = await transferFeeMint(100, 1_000_000n);
    await scheduleTransferFee(mint, 0, 0n);
    await expectTransferFeeRejected(() => allowMint(mint));
  });

  // 12.5 A TransferFeeConfig that computes a zero fee is allowed and settles exactly: both fields zero
  // (PYUSD / USDG), 0 bps with a maximum fee (AUSD), or bps with a zero maximum fee
  it("12.5 zero TransferFee mint allowed, deposit and release are exact", async () => {
    for (const [bps, maxFee] of [
      [0, 0n],
      [0, 1_000_000n],
      [100, 0n],
    ] as const) {
      const { mint, authorityAta } = await transferFeeMint(bps, maxFee);
      await allowMint(mint);

      await depositReserveRelease(
        mint,
        getMintFeeConfigAddress(mint, escrowProgram.programId),
        authorityAta
      );
    }
  });

  // 12.6 A fee scheduled after allowlisting blocks deposits and fee config updates
  it("12.6 scheduled TransferFee blocks deposit, createDelegate and setMintFeeConfig", async () => {
    const { mint, authorityAta } = await transferFeeMint(0, 0n);
    await allowMint(mint);
    const mintFeeConfig = getMintFeeConfigAddress(
      mint,
      escrowProgram.programId
    );

    await expectTransferFeeRejected(() =>
      depositReserveRelease(mint, mintFeeConfig, authorityAta, () =>
        scheduleTransferFee(mint)
      )
    );

    await expectTransferFeeRejected(() => createNewDelegate(mint));

    await expectTransferFeeRejected(() =>
      escrowProgram.methods
        .setMintFeeConfig(new anchor.BN(0), new anchor.BN(0), new anchor.BN(0))
        .accountsPartial({
          tokenConfigAuthority: provider.wallet.publicKey,
          protocolConfig,
          mintAccount: mint,
          mintFeeConfig,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .rpc()
    );
  });

  // 12.7 Release and refund stay unchecked, so a fee scheduled after deposit cannot strand open deposits
  it("12.7 deposits open before a fee is scheduled still release and refund exactly", async () => {
    const { mint, authorityAta } = await transferFeeMint(0, 0n);
    await allowMint(mint);
    const mintFeeConfig = getMintFeeConfigAddress(
      mint,
      escrowProgram.programId
    );
    const toRelease = await openDeposit(mint, mintFeeConfig, authorityAta);
    const toRefund = await openDeposit(mint, mintFeeConfig, authorityAta);

    // The fee lands in newer_transfer_fee for epoch + 2, which localnet does not reach in this test.
    await scheduleTransferFee(mint);

    await reserveDeposit(toRelease);
    await releaseDeposit(toRelease);
    expect(
      (await balance(await ata(mint, toRelease.recipient.publicKey))).toString()
    ).to.equal(DEPOSIT_AMOUNT.toString());

    const before = await balance(toRefund.depositorAta);
    await refundDeposit(toRefund);
    expect((await balance(toRefund.depositorAta)) - before).to.equal(
      BigInt(DEPOSIT_AMOUNT.toString())
    );
  });

  async function requireIncomingMemos(d: OpenDeposit) {
    const tx = new anchor.web3.Transaction().add(
      createReallocateInstruction(
        d.depositorAta,
        d.payer.publicKey,
        [ExtensionType.MemoTransfer],
        d.depositor.publicKey,
        [],
        TOKEN_2022_PROGRAM_ID
      ),
      createEnableRequiredMemoTransfersInstruction(
        d.depositorAta,
        d.depositor.publicKey,
        [],
        TOKEN_2022_PROGRAM_ID
      )
    );
    await provider.sendAndConfirm(tx, [d.payer, d.depositor]);
  }

  // Anyone can send tokens to an escrow ATA, which leaves a surplus that release returns.
  async function donateToEscrow(
    d: OpenDeposit,
    authorityAta: PublicKey,
    amount: bigint
  ) {
    const authority = provider.wallet.payer as Keypair;
    await transferCheckedWithTransferHook(
      provider.connection,
      authority,
      authorityAta,
      d.mint,
      d.escrowAta,
      authority,
      amount,
      MINT_DECIMALS,
      [],
      undefined,
      d.tokenProgram
    );
  }

  // Empties and closes the depositor's ATA, which a depositor can do at any time to keep the rent.
  async function closeDepositorAta(d: OpenDeposit, sink: PublicKey) {
    const left = await balance(d.depositorAta, d.tokenProgram);
    await transferCheckedWithTransferHook(
      provider.connection,
      d.payer,
      d.depositorAta,
      d.mint,
      sink,
      d.depositor,
      left,
      MINT_DECIMALS,
      [],
      undefined,
      d.tokenProgram
    );
    await closeAccount(
      provider.connection,
      d.payer,
      d.depositorAta,
      d.depositor.publicKey,
      d.depositor,
      [],
      undefined,
      d.tokenProgram
    );
    expect(await lamports(d.depositorAta)).to.equal(0);
  }

  const lamports = (account: PublicKey) =>
    provider.connection.getBalance(account);

  // Runs `settle` and checks the payer got the escrow and deposit rent back and paid only for `created`.
  async function expectPayerRent(
    d: OpenDeposit,
    created: PublicKey[],
    settle: () => Promise<unknown>
  ) {
    const sum = async (accounts: PublicKey[]) =>
      (await Promise.all(accounts.map(lamports))).reduce((a, b) => a + b, 0);
    const payerBefore = await lamports(d.payer.publicKey);
    const recovered = await sum([d.escrowAta, d.deposit]);
    const createdBefore = await sum(created);
    await settle();
    expect((await lamports(d.payer.publicKey)) - payerBefore).to.equal(
      recovered - ((await sum(created)) - createdBefore)
    );
  }

  async function burnAndCloseDepositorAta(d: OpenDeposit) {
    const authority = provider.wallet.payer as Keypair;
    await burn(
      provider.connection,
      authority,
      d.depositorAta,
      d.mint,
      d.depositor,
      await balance(d.depositorAta),
      [],
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    await closeAccount(
      provider.connection,
      authority,
      d.depositorAta,
      authority.publicKey,
      d.depositor,
      [],
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
  }

  // 12.8 A depositor ATA that requires incoming memos cannot block release or refund
  it("12.8 depositor ATA requiring memos still receives the surplus and the refund", async () => {
    const { mint, authorityAta } = await transferFeeMint(0, 0n);
    await allowMint(mint);
    const mintFeeConfig = getMintFeeConfigAddress(
      mint,
      escrowProgram.programId
    );

    const released = await openDeposit(mint, mintFeeConfig, authorityAta);
    await reserveDeposit(released);
    await requireIncomingMemos(released);
    await donateToEscrow(released, authorityAta, 1n);
    const releasedBefore = await balance(released.depositorAta);
    const releaseSignature = await releaseDeposit(released);
    expect(
      (await balance(await ata(mint, released.recipient.publicKey))).toString()
    ).to.equal(DEPOSIT_AMOUNT.toString());
    expect((await balance(released.depositorAta)) - releasedBefore).to.equal(
      1n
    );
    const releasedEvent = await findProgramEvent(
      escrowProgram,
      releaseSignature,
      "released"
    );
    expect(releasedEvent.mint.toBase58()).to.equal(mint.toBase58());
    expect(releasedEvent.surplusTokenAccount.toBase58()).to.equal(
      released.depositorAta.toBase58()
    );

    const refunded = await openDeposit(mint, mintFeeConfig, authorityAta);
    await requireIncomingMemos(refunded);
    await donateToEscrow(refunded, authorityAta, 1n);
    const refundedBefore = await balance(refunded.depositorAta);
    const refundSignature = await refundDeposit(refunded);
    const refundedEvent = await findProgramEvent(
      escrowProgram,
      refundSignature,
      "refunded"
    );
    expect(refundedEvent.mint.toBase58()).to.equal(mint.toBase58());
    expect((await balance(refunded.depositorAta)) - refundedBefore).to.equal(
      BigInt(DEPOSIT_AMOUNT.toString()) + 1n
    );
  });

  // 12.9 A depositor ATA that cannot take a plain credit sends the surplus to the treasury, and the
  // payout still lands
  it("12.9 frozen depositor ATA does not block release, surplus goes to the treasury", async () => {
    const authority = provider.wallet.payer as Keypair;
    const { mint, mintFeeConfig, authorityAta } =
      await setupToken2022MintAndFund(escrowProgram, provider, authority, {
        freezeAuthority: true,
      });

    const d = await openDeposit(mint, mintFeeConfig!, authorityAta);
    await reserveDeposit(d);
    await donateToEscrow(d, authorityAta, 7n);
    await freezeAccount(
      provider.connection,
      authority,
      d.depositorAta,
      mint,
      authority,
      [],
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const treasuryAta = await ata(mint, treasurerKeypair.publicKey);
    const treasuryBefore = (await provider.connection.getAccountInfo(
      treasuryAta
    ))
      ? await balance(treasuryAta)
      : 0n;
    const depositorBefore = await balance(d.depositorAta);

    const signature = await releaseDeposit(d);

    expect(
      (await balance(await ata(mint, d.recipient.publicKey))).toString()
    ).to.equal(DEPOSIT_AMOUNT.toString());
    expect((await balance(treasuryAta)) - treasuryBefore).to.equal(7n);
    expect(await balance(d.depositorAta)).to.equal(depositorBefore);
    const event = await findProgramEvent(escrowProgram, signature, "released");
    expect(event.surplusAmount.toString()).to.equal("7");
    expect(event.surplusTokenAccount.toBase58()).to.equal(
      treasuryAta.toBase58()
    );
  });

  // 12.10 A classic SPL account's owner can be reassigned, which used to fail release and refund on
  // the ATA owner constraint. The escrow now checks the depositor ATA by address only.
  it("12.10 reassigned classic depositor ATA does not block release or refund", async () => {
    const { mint, mintFeeConfig, authorityTokenAccount } =
      await setupMintAndFund();
    const reassign = async (d: OpenDeposit) =>
      setAuthority(
        provider.connection,
        d.payer,
        d.depositorAta,
        d.depositor,
        AuthorityType.AccountOwner,
        Keypair.generate().publicKey,
        [],
        undefined,
        TOKEN_PROGRAM_ID
      );

    const released = await openDeposit(
      mint,
      mintFeeConfig!,
      authorityTokenAccount,
      undefined,
      TOKEN_PROGRAM_ID
    );
    await reserveDeposit(released);
    await reassign(released);
    await releaseDeposit(released);
    expect(
      (
        await balance(
          await ata(mint, released.recipient.publicKey, TOKEN_PROGRAM_ID),
          TOKEN_PROGRAM_ID
        )
      ).toString()
    ).to.equal(DEPOSIT_AMOUNT.toString());

    const refunded = await openDeposit(
      mint,
      mintFeeConfig!,
      authorityTokenAccount,
      undefined,
      TOKEN_PROGRAM_ID
    );
    await reassign(refunded);
    const before = await balance(refunded.depositorAta, TOKEN_PROGRAM_ID);
    await refundDeposit(refunded);
    expect(
      (await balance(refunded.depositorAta, TOKEN_PROGRAM_ID)) - before
    ).to.equal(BigInt(DEPOSIT_AMOUNT.toString()));
  });

  // 12.10b The payer funds a closed depositor ATA only when tokens go to it
  it("12.10b closed depositor ATA is created only when tokens go to it", async () => {
    const { mint, mintFeeConfig, authorityTokenAccount } =
      await setupMintAndFund();
    const open = async (surplus: bigint) => {
      const d = await openDeposit(
        mint,
        mintFeeConfig!,
        authorityTokenAccount,
        undefined,
        TOKEN_PROGRAM_ID
      );
      if (surplus > 0n) await donateToEscrow(d, authorityTokenAccount, surplus);
      await closeDepositorAta(d, authorityTokenAccount);
      return d;
    };
    const releaseAccounts = async (d: OpenDeposit) => [
      await ata(mint, d.recipient.publicKey, TOKEN_PROGRAM_ID),
      await ata(mint, treasurerKeypair.publicKey, TOKEN_PROGRAM_ID),
    ];

    const exact = await open(0n);
    await reserveDeposit(exact);
    // The address is still checked when nothing goes to the account.
    await expectCode(
      () => releaseDeposit({ ...exact, depositorAta: authorityTokenAccount }),
      "InvalidDepositorAta"
    );
    await expectPayerRent(exact, await releaseAccounts(exact), () =>
      releaseDeposit(exact)
    );
    expect(await provider.connection.getAccountInfo(exact.depositorAta)).to.be
      .null;

    const surplus = await open(3n);
    await reserveDeposit(surplus);
    await expectPayerRent(
      surplus,
      [...(await releaseAccounts(surplus)), surplus.depositorAta],
      () => releaseDeposit(surplus)
    );
    expect(await balance(surplus.depositorAta, TOKEN_PROGRAM_ID)).to.equal(3n);

    const refunded = await open(0n);
    await expectPayerRent(refunded, [refunded.depositorAta], () =>
      refundDeposit(refunded)
    );
    expect(await balance(refunded.depositorAta, TOKEN_PROGRAM_ID)).to.equal(
      BigInt(DEPOSIT_AMOUNT.toString())
    );
  });

  // 12.11 Release and refund forward a transfer hook's accounts, so a mint whose issuer enables a hook
  // still settles. The strict mock hook fails when its validation PDA is not forwarded.
  it("12.11 hooked mint releases with surplus and refunds when the hook accounts are passed", async () => {
    const authority = provider.wallet.payer as Keypair;
    // A permanent delegate too, so the pinned-delegate check also runs on a hooked deposit.
    const {
      mint,
      mintFeeConfig,
      depositorAta: authorityAta,
      extraAccountMetaList,
    } = await setupTransferHookMint(
      escrowProgram,
      provider,
      authority,
      authority,
      { permanentDelegate: Keypair.generate().publicKey }
    );
    const hookAccounts =
      buildTransferHookRemainingAccounts(extraAccountMetaList);
    // A 1% protocol fee, so release runs the net, fee and surplus transfers under the hook.
    await escrowProgram.methods
      .setMintFeeConfig(
        new anchor.BN(10_000),
        new anchor.BN(0),
        new anchor.BN(1_000_000_000)
      )
      .accountsPartial({
        tokenConfigAuthority: provider.wallet.publicKey,
        protocolConfig,
        mintAccount: mint,
        mintFeeConfig: mintFeeConfig!,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      })
      .rpc();

    const released = await openDeposit(
      mint,
      mintFeeConfig!,
      authorityAta,
      undefined,
      TOKEN_2022_PROGRAM_ID,
      hookAccounts
    );
    await reserveDeposit(released);
    await donateToEscrow(released, authorityAta, 1n);
    const fee = BigInt(
      (
        await escrowProgram.account.depositInfo.fetch(released.deposit)
      ).feeAmount.toString()
    );
    expect(fee > 0n, "the fee transfer must run").to.equal(true);
    const treasuryAta = await ata(mint, treasurerKeypair.publicKey);
    const treasuryBefore = (await provider.connection.getAccountInfo(
      treasuryAta
    ))
      ? await balance(treasuryAta)
      : 0n;

    let err: any;
    try {
      await releaseDeposit({ ...released, remainingAccounts: [] });
    } catch (e) {
      err = e;
    }
    expect(
      [String(err), ...(err?.logs ?? [])].join("\n"),
      "release without the hook accounts"
    ).to.match(MISSING_HOOK_ACCOUNT);

    const depositorBefore = await balance(released.depositorAta);
    await releaseDeposit(released);
    expect(
      await balance(await ata(mint, released.recipient.publicKey))
    ).to.equal(BigInt(DEPOSIT_AMOUNT.toString()) - fee);
    expect((await balance(treasuryAta)) - treasuryBefore).to.equal(fee);
    expect((await balance(released.depositorAta)) - depositorBefore).to.equal(
      1n
    );

    const refunded = await openDeposit(
      mint,
      mintFeeConfig!,
      authorityAta,
      undefined,
      TOKEN_2022_PROGRAM_ID,
      hookAccounts
    );
    const refundedBefore = await balance(refunded.depositorAta);
    await refundDeposit(refunded);
    expect((await balance(refunded.depositorAta)) - refundedBefore).to.equal(
      BigInt(DEPOSIT_AMOUNT.toString())
    );
  });

  // The anchor error code a failed call carries, for exact matching.
  async function expectCode(action: () => Promise<unknown>, code: string) {
    let err: any;
    try {
      await action();
    } catch (e) {
      err = e;
    }
    expect(err, `expected ${code}`).to.exist;
    expect(err.error?.errorCode?.code, String(err)).to.equal(code);
  }

  // Moves (or, with null, clears) the mint's permanent delegate. Signed by the current delegate.
  async function setPermanentDelegate(
    mint: PublicKey,
    current: Keypair,
    next: PublicKey | null
  ) {
    await setAuthority(
      provider.connection,
      provider.wallet.payer as Keypair,
      mint,
      current,
      AuthorityType.PermanentDelegate,
      next,
      [],
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
  }

  function pinPermanentDelegate(
    mint: PublicKey,
    expected: PublicKey,
    signer?: Keypair
  ) {
    const builder = escrowProgram.methods
      .pinMintPermanentDelegate(expected)
      .accountsPartial({
        tokenConfigAuthority: signer?.publicKey ?? provider.wallet.publicKey,
        protocolConfig,
        mintAccount: mint,
        mintFeeConfig: getMintFeeConfigAddress(mint, escrowProgram.programId),
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      });
    return signer ? builder.signers([signer]).rpc() : builder.rpc();
  }

  function setFees(mint: PublicKey, pct: number, min: number, max: number) {
    return escrowProgram.methods
      .setMintFeeConfig(
        new anchor.BN(pct),
        new anchor.BN(min),
        new anchor.BN(max)
      )
      .accountsPartial({
        tokenConfigAuthority: provider.wallet.publicKey,
        protocolConfig,
        mintAccount: mint,
        mintFeeConfig: getMintFeeConfigAddress(mint, escrowProgram.programId),
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      })
      .rpc();
  }

  function fetchMintFeeConfig(mint: PublicKey) {
    return escrowProgram.account.mintFeeConfig.fetch(
      getMintFeeConfigAddress(mint, escrowProgram.programId)
    );
  }

  // 12.12 A permanent delegate is pinned at allowMint. A rotation to another key stops new deposits
  // until the new key is pinned, while deposits already open still settle.
  it("12.12 PermanentDelegate pinned at allowMint, rotation stops deposits until re-pinned", async () => {
    const delegate = Keypair.generate();
    const rotated = Keypair.generate();
    // The PYUSD / USDG shape: a zero-fee TransferFeeConfig next to a PermanentDelegate
    const { mint, authorityAta } = await setupToken2022MintAndFund(
      escrowProgram,
      provider,
      provider.wallet.payer as Keypair,
      {
        skipAllowlist: true,
        transferFee: { feeBasisPoints: 0, maxFee: 0n },
        permanentDelegate: delegate.publicKey,
      }
    );
    const mintFeeConfig = getMintFeeConfigAddress(
      mint,
      escrowProgram.programId
    );

    // allowMint pins only the key the caller reviewed.
    await expectCode(() => allowMint(mint), "PermanentDelegateChanged");
    await expectCode(
      () => allowMint(mint, rotated.publicKey),
      "PermanentDelegateChanged"
    );
    expect(await provider.connection.getAccountInfo(mintFeeConfig)).to.equal(
      null
    );
    const allowSig = await allowMint(mint, delegate.publicKey);
    const allowed = await findProgramEvent(
      escrowProgram,
      allowSig,
      "MintAllowed"
    );
    expect(allowed.permanentDelegate.toBase58()).to.equal(
      delegate.publicKey.toBase58()
    );
    expect(
      (await fetchMintFeeConfig(mint)).permanentDelegate.toBase58()
    ).to.equal(delegate.publicKey.toBase58());
    expect(
      (await provider.connection.getAccountInfo(mintFeeConfig))!.data.length
    ).to.equal(96);

    const toRelease = await openDeposit(mint, mintFeeConfig, authorityAta);
    const toRefund = await openDeposit(mint, mintFeeConfig, authorityAta);

    await setPermanentDelegate(mint, delegate, rotated.publicKey);
    await expectCode(
      () => openDeposit(mint, mintFeeConfig, authorityAta),
      "PermanentDelegateChanged"
    );

    // A fee change neither checks nor re-pins the delegate.
    await setFees(mint, 10_000, 1, 1_000_000_000);
    let config = await fetchMintFeeConfig(mint);
    expect(config.permanentDelegate.toBase58()).to.equal(
      delegate.publicKey.toBase58()
    );
    expect(config.feePercentage6.toNumber()).to.equal(10_000);

    // Deposits opened before the rotation still settle exactly.
    await reserveDeposit(toRelease);
    await releaseDeposit(toRelease);
    expect(
      (await balance(await ata(mint, toRelease.recipient.publicKey))).toString()
    ).to.equal(DEPOSIT_AMOUNT.toString());
    const refundBefore = await balance(toRefund.depositorAta);
    await refundDeposit(toRefund);
    expect((await balance(toRefund.depositorAta)) - refundBefore).to.equal(
      BigInt(DEPOSIT_AMOUNT.toString())
    );

    await expectCode(() => createNewDelegate(mint), "PermanentDelegateChanged");

    // Re-pin: only token_config_authority, and only the live key.
    const stranger = await generateFundedKeypair();
    await expectCode(
      () => pinPermanentDelegate(mint, rotated.publicKey, stranger),
      "Unauthorized"
    );
    // Another mint's live delegate can never be pinned on this mint's config.
    const other = Keypair.generate();
    const otherMint = await setupToken2022MintAndFund(
      escrowProgram,
      provider,
      provider.wallet.payer as Keypair,
      { permanentDelegate: other.publicKey }
    );
    await expectCode(
      () =>
        escrowProgram.methods
          .pinMintPermanentDelegate(other.publicKey)
          .accountsPartial({
            tokenConfigAuthority: provider.wallet.publicKey,
            protocolConfig,
            mintAccount: otherMint.mint,
            mintFeeConfig,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .rpc(),
      "InvalidMint"
    );
    await expectCode(
      () => pinPermanentDelegate(mint, delegate.publicKey),
      "PermanentDelegateChanged"
    );
    const pinSig = await pinPermanentDelegate(mint, rotated.publicKey);
    const pinned = await findProgramEvent(
      escrowProgram,
      pinSig,
      "MintPermanentDelegatePinned"
    );
    expect(pinned.previous.toBase58()).to.equal(delegate.publicKey.toBase58());
    expect(pinned.delegate.toBase58()).to.equal(rotated.publicKey.toBase58());
    config = await fetchMintFeeConfig(mint);
    expect(config.permanentDelegate.toBase58()).to.equal(
      rotated.publicKey.toBase58()
    );
    expect(config.feePercentage6.toNumber()).to.equal(10_000);
    expect(config.minFee6.toNumber()).to.equal(1);
    expect(config.maxFee6.toNumber()).to.equal(1_000_000_000);
    await openDeposit(mint, mintFeeConfig, authorityAta);
    await createNewDelegate(mint);

    // A cleared delegate holds no power, so deposits keep working without a re-pin.
    await setPermanentDelegate(mint, rotated, null);
    await openDeposit(mint, mintFeeConfig, authorityAta);
    await escrowProgram.methods
      .clearMintFeeConfig()
      .accountsPartial({
        tokenConfigAuthority: provider.wallet.publicKey,
        protocolConfig,
        mintFeeConfig,
      })
      .rpc();
    expect(
      (await fetchMintFeeConfig(mint)).permanentDelegate.toBase58()
    ).to.equal(rotated.publicKey.toBase58());
    await pinPermanentDelegate(mint, PublicKey.default);
    expect(
      (await fetchMintFeeConfig(mint)).permanentDelegate.toBase58()
    ).to.equal(PublicKey.default.toBase58());
  });

  // 12.13 A mint extension outside the accepted set is rejected on allowMint
  it("12.13 NonTransferable mint rejected on allowMint", async () => {
    const { mint } = await setupToken2022MintAndFund(
      escrowProgram,
      provider,
      provider.wallet.payer as Keypair,
      { skipAllowlist: true, nonTransferable: true }
    );
    await expectRejected(() => allowMint(mint), /MintExtensionNotAllowed/);
    const info = await provider.connection.getAccountInfo(
      getMintFeeConfigAddress(mint, escrowProgram.programId)
    );
    expect(info).to.equal(null);
  });

  // A transaction marks its fee payer a signer whatever the client sets. The transfer helper clears
  // that flag for hook accounts too, and this guard refuses the account before any transfer.
  it("12.13b PermissionedBurn mint rejected on allowMint", async () => {
    const authority = provider.wallet.payer as Keypair;
    const { mint } = await setupTransferHookMint(
      escrowProgram,
      provider,
      authority,
      authority,
      {
        skipAllowlist: true,
        permissionedBurn: Keypair.generate().publicKey,
      }
    );
    await expectRejected(() => allowMint(mint), /MintExtensionNotAllowed/);
  });

  it("12.14 hooked deposit refused when the hook's list names a signer", async () => {
    const authority = provider.wallet.payer as Keypair;
    const { mint, mintFeeConfig, depositorAta, extraAccountMetaList } =
      await setupTransferHookMint(
        escrowProgram,
        provider,
        authority,
        authority,
        {
          hookSigner: provider.wallet.publicKey,
        }
      );
    await expectRejected(
      () =>
        openDeposit(
          mint,
          mintFeeConfig!,
          depositorAta,
          undefined,
          TOKEN_2022_PROGRAM_ID,
          buildTransferHookRemainingAccounts(extraAccountMetaList, [
            provider.wallet.publicKey,
          ])
        ),
      /HookAccountSignerNotAllowed/
    );
  });
  // 12.15 Disallow and allow again pins the new key, and a mint whose delegate was cleared is
  // allowed with no delegate.
  it("12.15 PermanentDelegate re-allowed with the new key, cleared delegate allowed", async () => {
    const delegate = Keypair.generate();
    const rotated = Keypair.generate();
    const { mint, authorityAta } = await setupToken2022MintAndFund(
      escrowProgram,
      provider,
      provider.wallet.payer as Keypair,
      { skipAllowlist: true, permanentDelegate: delegate.publicKey }
    );
    const mintFeeConfig = getMintFeeConfigAddress(
      mint,
      escrowProgram.programId
    );
    await allowMint(mint, delegate.publicKey);
    await setPermanentDelegate(mint, delegate, rotated.publicKey);
    await escrowProgram.methods
      .disallowMint()
      .accountsPartial({
        tokenConfigAuthority: provider.wallet.publicKey,
        protocolConfig,
        mintFeeConfig,
      })
      .rpc();
    await expectCode(
      () => pinPermanentDelegate(mint, rotated.publicKey),
      "AccountNotInitialized"
    );
    await expectCode(
      () => allowMint(mint, delegate.publicKey),
      "PermanentDelegateChanged"
    );
    await allowMint(mint, rotated.publicKey);
    await openDeposit(mint, mintFeeConfig, authorityAta);

    const cleared = Keypair.generate();
    const clearedMint = await setupToken2022MintAndFund(
      escrowProgram,
      provider,
      provider.wallet.payer as Keypair,
      { skipAllowlist: true, permanentDelegate: cleared.publicKey }
    );
    await setPermanentDelegate(clearedMint.mint, cleared, null);
    await expectCode(
      () => allowMint(clearedMint.mint, cleared.publicKey),
      "PermanentDelegateChanged"
    );
    const allowSig = await allowMint(clearedMint.mint);
    const allowed = await findProgramEvent(
      escrowProgram,
      allowSig,
      "MintAllowed"
    );
    expect(allowed.permanentDelegate.toBase58()).to.equal(
      PublicKey.default.toBase58()
    );
    await openDeposit(
      clearedMint.mint,
      getMintFeeConfigAddress(clearedMint.mint, escrowProgram.programId),
      clearedMint.authorityAta
    );
  });

  // 12.16 A permanent delegate seizes from open deposits. An underfunded deposit cannot release and
  // refunds what is left, another deposit of the mint still releases in full, and an emptied deposit
  // refunds and closes with no transfer, also on a mint whose hook refuses a 0 transfer.
  for (const hooked of [false, true]) {
    it(`12.16 PermanentDelegate seizure, partial then full, ${
      hooked ? "hooked" : "plain"
    } mint`, async () => {
      const authority = provider.wallet.payer as Keypair;
      const delegate = Keypair.generate();
      let mint: PublicKey;
      let authorityAta: PublicKey;
      let hookAccounts: anchor.web3.AccountMeta[] = [];
      if (hooked) {
        const setup = await setupTransferHookMint(
          escrowProgram,
          provider,
          authority,
          authority,
          { permanentDelegate: delegate.publicKey }
        );
        mint = setup.mint;
        authorityAta = setup.depositorAta;
        hookAccounts = buildTransferHookRemainingAccounts(
          setup.extraAccountMetaList
        );
      } else {
        const setup = await setupToken2022MintAndFund(
          escrowProgram,
          provider,
          authority,
          { permanentDelegate: delegate.publicKey }
        );
        mint = setup.mint;
        authorityAta = setup.authorityAta;
      }
      const mintFeeConfig = getMintFeeConfigAddress(
        mint,
        escrowProgram.programId
      );
      const open = () =>
        openDeposit(
          mint,
          mintFeeConfig,
          authorityAta,
          undefined,
          TOKEN_2022_PROGRAM_ID,
          hookAccounts
        );
      const seized = (
        await splGetOrCreateAssociatedTokenAccount(
          provider.connection,
          authority,
          mint,
          delegate.publicKey,
          false,
          undefined,
          undefined,
          TOKEN_2022_PROGRAM_ID
        )
      ).address;
      const seize = (d: OpenDeposit, amount: bigint) =>
        transferCheckedWithTransferHook(
          provider.connection,
          authority,
          d.escrowAta,
          mint,
          seized,
          delegate,
          amount,
          MINT_DECIMALS,
          [],
          undefined,
          TOKEN_2022_PROGRAM_ID
        );
      const amount = BigInt(DEPOSIT_AMOUNT.toString());

      const partial = await open();
      const intact = await open();
      const emptied = await open();
      const part = amount / 4n;
      await seize(partial, part);
      await seize(emptied, amount);

      await reserveDeposit(partial);
      await expectCode(
        () => releaseDeposit(partial),
        "InsufficientEscrowBalance"
      );

      // Refunded with the reserved quote hash, which is what the deposit now carries.
      const partialBefore = await balance(partial.depositorAta);
      const refundMessage = await createMessage("refund", [
        partial.depositHash,
        quoteHashFor(partial.depositHash),
      ]);
      await escrowProgram.methods
        .refund()
        .accountsPartial({
          protocolConfig,
          deposit: partial.deposit,
          escrowAta: partial.escrowAta,
          depositor: partial.depositor.publicKey,
          depositorAta: partial.depositorAta,
          mint,
          payer: partial.payer.publicKey,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
        })
        .remainingAccounts(hookAccounts)
        .preInstructions([refundSigIx(partial.releaser, refundMessage)])
        .signers([partial.payer])
        .rpc();
      expect((await balance(partial.depositorAta)) - partialBefore).to.equal(
        amount - part
      );
      expect(await provider.connection.getAccountInfo(partial.escrowAta)).to.be
        .null;

      await reserveDeposit(intact);
      const fee = BigInt(
        (
          await escrowProgram.account.depositInfo.fetch(intact.deposit)
        ).feeAmount.toString()
      );
      await releaseDeposit(intact);
      expect(
        await balance(await ata(mint, intact.recipient.publicKey))
      ).to.equal(amount - fee);

      // Nothing to return, so the closed depositor ATA is not created.
      await closeDepositorAta(emptied, authorityAta);
      await expectCode(
        () => refundDeposit({ ...emptied, depositorAta: authorityAta }),
        "InvalidDepositorAta"
      );
      await expectPayerRent(emptied, [], () => refundDeposit(emptied));
      expect(await provider.connection.getAccountInfo(emptied.depositorAta)).to
        .be.null;
      expect(await provider.connection.getAccountInfo(emptied.escrowAta)).to.be
        .null;
      expect(await balance(seized)).to.equal(part + amount);
    });
  }

  // 12.17 A frozen account cannot take a token revoke, but the record still closes. The approval left
  // behind lets no deposit through after the thaw, and the next delegate replaces it.
  for (const tokenProgram of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    it(`12.17 revoke closes the record of a frozen account, ${
      tokenProgram.equals(TOKEN_PROGRAM_ID) ? "classic" : "Token-2022"
    } mint`, async () => {
      const authority = provider.wallet.payer as Keypair;
      let mint: PublicKey;
      let authorityAta: PublicKey;
      if (tokenProgram.equals(TOKEN_PROGRAM_ID)) {
        const setup = await setupMintAndFund(
          undefined,
          undefined,
          undefined,
          authority.publicKey
        );
        mint = setup.mint;
        authorityAta = setup.authorityTokenAccount;
      } else {
        const setup = await setupToken2022MintAndFund(
          escrowProgram,
          provider,
          authority,
          { freezeAuthority: true }
        );
        mint = setup.mint;
        authorityAta = setup.authorityAta;
      }
      const readAccount = (account: PublicKey) =>
        getAccount(provider.connection, account, undefined, tokenProgram);
      const revoke = (c: CreatedDelegate) =>
        escrowProgram.methods
          .revokeDelegate()
          .accountsPartial({
            protocolConfig,
            escrowDelegate: c.delegate,
            authority: c.depositor.publicKey,
            authorityAta: c.depositorAta,
            payer: c.payer.publicKey,
            tokenProgram,
          })
          .signers([c.depositor, c.payer])
          .rpc();

      let created: CreatedDelegate | undefined;
      let error: any;
      try {
        await openDeposit(
          mint,
          getMintFeeConfigAddress(mint, escrowProgram.programId),
          authorityAta,
          async (c) => {
            const freezeArgs = [
              provider.connection,
              authority,
              c.depositorAta,
              mint,
              authority,
              [] as Keypair[],
              undefined,
              tokenProgram,
            ] as const;
            await freezeAccount(...freezeArgs);

            const rent = await provider.connection.getBalance(c.delegate);
            const before = await provider.connection.getBalance(
              c.payer.publicKey
            );
            const signature = await revoke(c);
            expect(
              await provider.connection.getAccountInfo(c.delegate)
            ).to.equal(null);
            expect(
              (await provider.connection.getBalance(c.payer.publicKey)) - before
            ).to.equal(rent);
            const event = await findProgramEvent(
              escrowProgram,
              signature,
              "delegateRevoked"
            );
            expect(event.delegate.toBase58()).to.equal(c.delegate.toBase58());

            await thawAccount(...freezeArgs);
            // Thawed, funded and still approved, so only the missing record can stop the deposit.
            const thawed = await readAccount(c.depositorAta);
            expect(thawed.isFrozen).to.equal(false);
            expect(thawed.delegate?.toBase58()).to.equal(c.delegate.toBase58());
            expect(thawed.delegatedAmount.toString()).to.equal(
              DELEGATE_CAPACITY.toString()
            );
            created = c;
          },
          tokenProgram
        );
      } catch (e) {
        error = e;
      }
      expect(created, String(error)).to.exist;
      expect(error?.error?.errorCode?.code, String(error)).to.equal(
        "AccountNotInitialized"
      );
      expect(error.error.origin).to.equal("escrow_delegate");

      const c = created!;
      const capacity = new anchor.BN(9);
      await escrowProgram.methods
        .createDelegate(
          Keypair.generate().publicKey,
          capacity,
          capacity,
          new anchor.BN(Math.floor(Date.now() / 1000) + 3600)
        )
        .accountsPartial({
          protocolConfig,
          authority: c.depositor.publicKey,
          escrowDelegate: c.delegate,
          authorityAta: c.depositorAta,
          mint,
          payer: c.payer.publicKey,
          tokenProgram,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([c.depositor, c.payer])
        .rpc();
      expect(
        (await readAccount(c.depositorAta)).delegatedAmount.toString()
      ).to.equal("9");

      await revoke(c);
      const cleared = await readAccount(c.depositorAta);
      expect(cleared.delegate).to.equal(null);
      expect(cleared.delegatedAmount.toString()).to.equal("0");
    });
  }

  interface RevocableDelegate {
    owner: Keypair;
    delegate: PublicKey;
    approval: () => Promise<{ delegate: string | undefined; amount: string }>;
  }

  // Creates a delegate for a new wallet, whose empty token account is created with it.
  async function createDelegateFor(
    mint: PublicKey,
    tokenProgram: PublicKey
  ): Promise<RevocableDelegate> {
    const owner = await generateFundedKeypair();
    const [delegate] = PublicKey.findProgramAddressSync(
      [ESCROW_DELEGATE_SEED, owner.publicKey.toBuffer(), mint.toBuffer()],
      escrowProgram.programId
    );
    const authorityAta = await getAssociatedTokenAddress(
      mint,
      owner.publicKey,
      false,
      tokenProgram
    );
    await escrowProgram.methods
      .createDelegate(
        Keypair.generate().publicKey,
        DELEGATE_CAPACITY,
        MAX_TRANSFER_SIZE,
        new anchor.BN(Math.floor(Date.now() / 1000) + 3600)
      )
      .accountsPartial({
        protocolConfig,
        authority: owner.publicKey,
        escrowDelegate: delegate,
        authorityAta,
        mint,
        payer: owner.publicKey,
        tokenProgram,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([owner])
      .rpc();
    const approval = async () => {
      const account = await getAccount(
        provider.connection,
        authorityAta,
        undefined,
        tokenProgram
      );
      return {
        delegate: account.delegate?.toBase58(),
        amount: account.delegatedAmount.toString(),
      };
    };
    return { owner, delegate, approval };
  }

  // Revokes with the token account address `tokenProgram` derives, as a client that picked it would.
  async function revokeWith(
    { owner, delegate }: RevocableDelegate,
    mint: PublicKey,
    tokenProgram: PublicKey,
    allowedMint = mint
  ) {
    await escrowProgram.methods
      .revokeDelegate()
      .accountsPartial({
        protocolConfig,
        escrowDelegate: delegate,
        authority: owner.publicKey,
        allowedMint,
        authorityAta: await getAssociatedTokenAddress(
          mint,
          owner.publicKey,
          false,
          tokenProgram
        ),
        payer: owner.publicKey,
        tokenProgram,
      })
      .signers([owner])
      .rpc();
  }

  for (const [name, tokenProgram, wrongProgram] of [
    ["classic", TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID],
    ["Token-2022", TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID],
  ] as const) {
    it(`12.18 revoke refuses the token program that does not own the ${name} mint`, async () => {
      const { mint } = tokenProgram.equals(TOKEN_PROGRAM_ID)
        ? await setupMintAndFund()
        : await setupToken2022MintAndFund(
            escrowProgram,
            provider,
            provider.wallet.payer as Keypair
          );
      const created = await createDelegateFor(mint, tokenProgram);

      // Naming another mint does not get around the check.
      for (const [allowedMint, code, origin] of [
        [mint, "ConstraintMintTokenProgram", "allowed_mint"],
        [Keypair.generate().publicKey, "ConstraintHasOne", "escrow_delegate"],
      ] as const) {
        let error: any;
        try {
          await revokeWith(created, mint, wrongProgram, allowedMint);
        } catch (err: any) {
          error = err;
        }
        expect(error?.error?.errorCode?.code, String(error)).to.equal(code);
        expect(error.error.origin).to.equal(origin);
        expect(
          await provider.connection.getAccountInfo(created.delegate)
        ).to.not.equal(null);
        expect(await created.approval()).to.deep.equal({
          delegate: created.delegate.toBase58(),
          amount: DELEGATE_CAPACITY.toString(),
        });
      }

      await revokeWith(created, mint, tokenProgram);
      expect(
        await provider.connection.getAccountInfo(created.delegate)
      ).to.equal(null);
      expect(await created.approval()).to.deep.equal({
        delegate: undefined,
        amount: "0",
      });
    });
  }

  it("12.19 revoke closes the record after the mint is closed", async () => {
    const issuer = provider.wallet.payer as Keypair;
    const { mint, authorityAta } = await setupToken2022MintAndFund(
      escrowProgram,
      provider,
      issuer,
      { mintCloseAuthority: true }
    );
    const [first, second] = [
      await createDelegateFor(mint, TOKEN_2022_PROGRAM_ID),
      await createDelegateFor(mint, TOKEN_2022_PROGRAM_ID),
    ];
    const supply = await getAccount(
      provider.connection,
      authorityAta,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    await burn(
      provider.connection,
      issuer,
      authorityAta,
      mint,
      issuer,
      supply.amount,
      [],
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    await closeAccount(
      provider.connection,
      issuer,
      mint,
      issuer.publicKey,
      issuer,
      [],
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    expect(await provider.connection.getAccountInfo(mint)).to.equal(null);

    // The mint's own program also clears the approval. The other one still closes the record.
    for (const [created, tokenProgram, left] of [
      [first, TOKEN_2022_PROGRAM_ID, { delegate: undefined, amount: "0" }],
      [
        second,
        TOKEN_PROGRAM_ID,
        {
          delegate: second.delegate.toBase58(),
          amount: DELEGATE_CAPACITY.toString(),
        },
      ],
    ] as const) {
      await revokeWith(created, mint, tokenProgram);
      expect(
        await provider.connection.getAccountInfo(created.delegate)
      ).to.equal(null);
      expect(await created.approval()).to.deep.equal(left);
    }
  });

  async function setFee(mint: PublicKey, mintFeeConfig: PublicKey) {
    await escrowProgram.methods
      .setMintFeeConfig(
        new anchor.BN(10_000),
        new anchor.BN(0),
        new anchor.BN(1_000_000_000)
      )
      .accountsPartial({
        tokenConfigAuthority: provider.wallet.publicKey,
        protocolConfig,
        mintAccount: mint,
        mintFeeConfig,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      })
      .rpc();
  }

  async function hookedMint() {
    const authority = provider.wallet.payer as Keypair;
    const setup = await setupTransferHookMint(
      escrowProgram,
      provider,
      authority,
      authority
    );
    return { ...setup, mintFeeConfig: setup.mintFeeConfig! };
  }

  // 12.20 The net, fee and surplus transfers share one 32 KiB heap. The depositor ATA is closed
  // first and the recipient's never existed, so release also pays for creating them. A derived
  // account costs more heap than a fixed one, and 8 of them do not fit.
  for (const [name, fixed, derived] of [
    ["fixed", 8, 0],
    ["derived", 0, 7],
  ] as const) {
    it(`12.20 releases with fee and surplus when the hook lists ${
      fixed + derived
    } ${name} accounts`, async () => {
      const { mint, mintFeeConfig, depositorAta, extraAccountMetaList } =
        await hookedMint();
      await setFee(mint, mintFeeConfig);
      const remainingAccounts = await setTransferHookExtras(
        mint,
        extraAccountMetaList,
        fixedHookExtras(fixed),
        derived
      );
      const d = await openDeposit(
        mint,
        mintFeeConfig,
        depositorAta,
        undefined,
        TOKEN_2022_PROGRAM_ID,
        remainingAccounts
      );
      await reserveDeposit(d);
      await donateToEscrow(d, depositorAta, 1n);
      const fee = BigInt(
        (
          await escrowProgram.account.depositInfo.fetch(d.deposit)
        ).feeAmount.toString()
      );
      expect(fee > 0n, "the fee transfer must run").to.equal(true);
      await burnAndCloseDepositorAta(d);

      await releaseDeposit(d);
      expect(await balance(await ata(mint, d.recipient.publicKey))).to.equal(
        BigInt(DEPOSIT_AMOUNT.toString()) - fee
      );
      expect(
        await balance(await ata(mint, treasurerKeypair.publicKey))
      ).to.equal(fee);
      expect(await balance(d.depositorAta)).to.equal(1n);
    });
  }

  // 12.21 An issuer can lengthen the list while a deposit is open, and the refund must still land.
  it("12.21 refunds an open deposit after the hook list grows to 15 accounts", async () => {
    const { mint, mintFeeConfig, depositorAta, extraAccountMetaList } =
      await hookedMint();
    const d = await openDeposit(
      mint,
      mintFeeConfig,
      depositorAta,
      undefined,
      TOKEN_2022_PROGRAM_ID,
      buildTransferHookRemainingAccounts(extraAccountMetaList)
    );
    const remainingAccounts = await setTransferHookExtras(
      mint,
      extraAccountMetaList,
      fixedHookExtras(15)
    );
    // The refund also pays for creating the depositor ATA.
    await burnAndCloseDepositorAta(d);
    await refundDeposit({ ...d, remainingAccounts });
    expect(await balance(d.depositorAta)).to.equal(
      BigInt(DEPOSIT_AMOUNT.toString())
    );
  });

  // 12.22 The mock hook fails when any account it receives is a signer, so landing proves the flag
  // was cleared.
  it("12.22 deposits when the hook list flags an account that does not sign", async () => {
    const { mint, mintFeeConfig, depositorAta, extraAccountMetaList } =
      await hookedMint();
    const flagged = Keypair.generate().publicKey;
    await openDeposit(
      mint,
      mintFeeConfig,
      depositorAta,
      // Set after openDeposit funds the depositor, whose client side transfer would keep the flag.
      async () => {
        await setTransferHookExtras(mint, extraAccountMetaList, [
          { pubkey: flagged, isSigner: true, isWritable: true },
        ]);
      },
      TOKEN_2022_PROGRAM_ID,
      buildTransferHookRemainingAccounts(extraAccountMetaList, [flagged])
    );
  });

  // 12.23 Both ATAs are then one account, which Anchor refuses unless `treasury_ata` is `dup`.
  it("12.23 releases when the recipient is the treasurer", async () => {
    const { mint, mintFeeConfig, authorityAta } =
      await setupToken2022MintAndFund(
        escrowProgram,
        provider,
        provider.wallet.payer as Keypair
      );
    await setFee(mint, mintFeeConfig!);
    const opened = await openDeposit(mint, mintFeeConfig!, authorityAta);
    const d = { ...opened, recipient: treasurerKeypair };
    const fee = BigInt(
      (
        await escrowProgram.account.depositInfo.fetch(d.deposit)
      ).feeAmount.toString()
    );
    await reserveDeposit(d);
    await releaseDeposit(d);
    expect(fee > 0n, "the fee transfer must run").to.equal(true);
    // Net and fee both land in the one account.
    expect(await balance(await ata(mint, treasurerKeypair.publicKey))).to.equal(
      BigInt(DEPOSIT_AMOUNT.toString())
    );
  });

  // 12.24 A hook may list the escrow's own MintFeeConfig as writable. Deposit must not hold that
  // account borrowed during the transfer.
  it("12.24 hooked mint whose list names MintFeeConfig as writable deposits and releases", async () => {
    const authority = provider.wallet.payer as Keypair;
    const { mint, mintFeeConfig, depositorAta, extraAccountMetaList } =
      await setupTransferHookMint(
        escrowProgram,
        provider,
        authority,
        authority
      );
    const remainingAccounts = await setTransferHookExtras(
      mint,
      extraAccountMetaList,
      [{ pubkey: mintFeeConfig!, isSigner: false, isWritable: true }]
    );
    // 1% with a 0.5 token minimum and no maximum.
    await setFees(mint, 1_000_000, 500_000, 0);
    const amount = BigInt(DEPOSIT_AMOUNT.toString());
    const expectedFee = computeExpectedFeeAtoms(amount, MINT_DECIMALS, {
      feePercentage6: 1_000_000n,
      minFee6: 500_000n,
      maxFee6: 0n,
    });
    expect(expectedFee > 0n && expectedFee < amount).to.equal(true);

    const d = await openDeposit(
      mint,
      mintFeeConfig!,
      depositorAta,
      undefined,
      TOKEN_2022_PROGRAM_ID,
      remainingAccounts
    );
    const stored = await escrowProgram.account.depositInfo.fetch(d.deposit);
    expect(stored.feeAmount.toString()).to.equal(expectedFee.toString());
    expect(await balance(d.escrowAta)).to.equal(amount);
    const [delegate] = PublicKey.findProgramAddressSync(
      [ESCROW_DELEGATE_SEED, d.depositor.publicKey.toBuffer(), mint.toBuffer()],
      escrowProgram.programId
    );
    expect(
      (
        await escrowProgram.account.escrowDelegate.fetch(delegate)
      ).remainingCapacity.toString()
    ).to.equal(DELEGATE_CAPACITY.sub(DEPOSIT_AMOUNT).toString());

    await reserveDeposit(d);
    await releaseDeposit(d);
    expect(await balance(await ata(mint, d.recipient.publicKey))).to.equal(
      amount - expectedFee
    );
    expect(await balance(await ata(mint, treasurerKeypair.publicKey))).to.equal(
      expectedFee
    );
  });
});
