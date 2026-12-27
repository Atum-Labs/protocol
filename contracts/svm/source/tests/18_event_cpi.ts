import {
  anchor,
  escrowProgram,
  fulfillmentProgram,
  provider,
  DEPOSIT_SEED,
  EVENT_IX_TAG,
  expect,
  Keypair,
  PublicKey,
  Program,
  SystemProgram,
  createStrictFulfillArgs,
  createStrictFulfillTimingArgs,
  depositSigIx,
  emittedEvents,
  findProgramEvent,
  ensureFulfillmentProxyInitialized,
  releaseSigIx,
  reserveSigIx,
  createPaymentId,
  createValidNonce,
  DEPOSIT_AMOUNT,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  generateFundedKeypair,
  getProgramDataAddress,
  setupMintAndFund,
  setupToken2022MintAndFund,
  createMessage,
  DELEGATE_CAPACITY,
  MAX_TRANSFER_SIZE,
  REPLAY_SEED,
  ESCROW_DELEGATE_SEED,
  ensureProtocolInitialized,
  quoteHashFor,
  destinationHash,
  depositComputeBudgetIx,
  MINT_DECIMALS,
  sendV0WithLookupTable,
  getParsedTransaction,
  getProtocolConfigAddress,
  TEST_PREDECESSOR_PROXY,
} from "./helpers";
import { readFileSync } from "fs";
import type { Idl } from "@coral-xyz/anchor";
import {
  getAssociatedTokenAddress,
  getOrCreateAssociatedTokenAccount,
  transferChecked,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);

// About 240 log bytes each, so together they fill the 10,000 byte log.
const LOG_PADDING = Array.from(
  { length: 48 },
  () =>
    new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [],
      data: Buffer.from("x"),
    })
);

const maxComputeIx = () =>
  ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

const eventAuthority = (programId: PublicKey) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("__event_authority")],
    programId
  )[0];

const plain = (fields: Record<string, { toString(): string }>) =>
  Object.fromEntries(
    Object.entries(fields).map(([name, value]) => [name, value.toString()])
  );

const V4_ESCROW_IDL: Idl = JSON.parse(
  readFileSync(
    "../bindings/typescript/escrow-encoding/idl-history/v4/escrow.json",
    "utf8"
  )
);

const camel = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);

// Runs the instructions without landing them. Signatures are not checked, so any role can be named.
async function simulate(instructions: TransactionInstruction[]) {
  const message = new TransactionMessage({
    payerKey: provider.wallet.publicKey,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [maxComputeIx(), ...instructions],
  }).compileToV0Message();
  const { value } = await provider.connection.simulateTransaction(
    new VersionedTransaction(message),
    {
      sigVerify: false,
      replaceRecentBlockhash: true,
      innerInstructions: true,
      commitment: "confirmed",
    }
  );
  return value;
}

// The custom error code of a refused simulation, null when it failed for another reason.
const customCode = (err: any): number | null =>
  err?.InstructionError?.[1]?.Custom ?? null;

describe("18. Events are inner instructions", () => {
  const authority = provider.wallet.payer as Keypair;

  // Opens a reserved deposit whose release is signed and ready. The recipient and treasury token
  // accounts exist already, so the release stays under the runtime's 64 instruction trace.
  async function reservedDeposit(
    protocolConfig: PublicKey,
    treasurer: PublicKey,
    mint: PublicKey,
    mintFeeConfig: PublicKey,
    authorityAta: PublicKey
  ) {
    const depositor = await generateFundedKeypair();
    const delegateSigner = await generateFundedKeypair();
    const reserver = await generateFundedKeypair();
    const releaser = await generateFundedKeypair();
    const recipient = await generateFundedKeypair();
    const payer = await generateFundedKeypair();

    const depositorAta = await getOrCreateAssociatedTokenAccount(
      provider.connection,
      authority,
      mint,
      depositor.publicKey,
      false,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    await transferChecked(
      provider.connection,
      authority,
      authorityAta,
      mint,
      depositorAta.address,
      authority,
      500_000_000n,
      MINT_DECIMALS,
      [],
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const recipientAta = await getOrCreateAssociatedTokenAccount(
      provider.connection,
      authority,
      mint,
      recipient.publicKey,
      false,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const treasuryAta = await getOrCreateAssociatedTokenAccount(
      provider.connection,
      authority,
      mint,
      treasurer,
      true,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );

    const [delegate] = PublicKey.findProgramAddressSync(
      [ESCROW_DELEGATE_SEED, depositor.publicKey.toBuffer(), mint.toBuffer()],
      escrowProgram.programId
    );
    const expiration = new anchor.BN(
      Math.floor(Date.now() / 1000) + 24 * 60 * 60
    );
    const delegateSignature = await escrowProgram.methods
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
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([depositor, payer])
      .rpc();
    const created = await findProgramEvent(
      escrowProgram,
      delegateSignature,
      "delegateCreated"
    );
    expect(plain(created)).to.deep.equal({
      authority: depositor.publicKey.toBase58(),
      delegate: delegate.toBase58(),
      delegateSigner: delegateSigner.publicKey.toBase58(),
      mint: mint.toBase58(),
      remainingCapacity: DELEGATE_CAPACITY.toString(),
      maxTransferSize: MAX_TRANSFER_SIZE.toString(),
      expiration: expiration.toString(),
    });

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
    const escrowAta = await getAssociatedTokenAddress(
      mint,
      deposit,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const depositSignature = await escrowProgram.methods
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
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .preInstructions([
        depositComputeBudgetIx(),
        depositSigIx(delegateSigner, depositHash),
      ])
      .signers([payer])
      .rpc();

    const deposited = await findProgramEvent(
      escrowProgram,
      depositSignature,
      "deposited"
    );
    expect(deposited.mint.toBase58()).to.equal(mint.toBase58());

    const reserveMessage = await createMessage("reserve", [
      recipient.publicKey.toBuffer(),
      depositHash,
      quoteHashFor(depositHash),
      DEPOSIT_AMOUNT.toBuffer("le", 8),
    ]);
    const reserveSignature = await escrowProgram.methods
      .reserve(
        recipient.publicKey,
        Array.from(quoteHashFor(depositHash)),
        DEPOSIT_AMOUNT
      )
      .accountsPartial({
        deposit,
        protocolConfig,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
        recipientWallet: recipient.publicKey,
      })
      .preInstructions([reserveSigIx(reserver, reserveMessage)])
      .rpc();
    const reserved = await findProgramEvent(
      escrowProgram,
      reserveSignature,
      "reserved"
    );
    expect(reserved.mint.toBase58()).to.equal(mint.toBase58());

    const releaseMessage = await createMessage("release", [
      depositHash,
      quoteHashFor(depositHash),
      recipient.publicKey.toBuffer(),
      DEPOSIT_AMOUNT.toBuffer("le", 8),
    ]);
    const releaseBuilder = escrowProgram.methods.release().accountsPartial({
      protocolConfig,
      deposit,
      escrowAta,
      recipient: recipient.publicKey,
      recipientAta: recipientAta.address,
      depositor: depositor.publicKey,
      depositorAta: depositorAta.address,
      treasurer,
      treasuryAta: treasuryAta.address,
      mint,
      payer: payer.publicKey,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
    });
    return {
      depositHash,
      payer,
      recipientAta: recipientAta.address,
      releaseSig: releaseSigIx(releaser, releaseMessage),
      releaseIx: await releaseBuilder.instruction(),
    };
  }

  const eventNames = (program: Program<any>, payloads: Buffer[]) =>
    payloads.map((payload) => {
      const event = program.coder.events.decode(payload.toString("base64"));
      if (!event) throw new Error("payload is not an event of the IDL");
      return camel(event.name);
    });

  // The events `program` recorded as inner instructions of a simulation.
  const simulatedEvents = (
    program: Program<any>,
    result: Awaited<ReturnType<typeof simulate>>
  ) =>
    eventNames(
      program,
      (result.innerInstructions ?? [])
        .flatMap((inner) => inner.instructions)
        .filter(
          (ix) => ix.programId.toString() === program.programId.toBase58()
        )
        .map((ix) =>
          Buffer.from(anchor.utils.bytes.bs58.decode((ix as any).data))
        )
        .filter((data) => data.subarray(0, 8).equals(EVENT_IX_TAG))
        .map((data) => data.subarray(8))
    );

  it("18.1. A release behind a full log still records Released", async () => {
    const protocolConfig = await ensureProtocolInitialized(
      escrowProgram,
      provider
    );
    const { treasurer } = await escrowProgram.account.protocolConfig.fetch(
      protocolConfig
    );
    const { mint, mintFeeConfig, authorityAta } =
      await setupToken2022MintAndFund(escrowProgram, provider, authority);
    const padded = await reservedDeposit(
      protocolConfig,
      treasurer,
      mint,
      mintFeeConfig!,
      authorityAta
    );

    const signature = await sendV0WithLookupTable(
      [maxComputeIx(), ...LOG_PADDING, padded.releaseSig, padded.releaseIx],
      [padded.payer]
    );
    const tx = await getParsedTransaction(signature);

    expect(tx.meta?.logMessages).to.include("Log truncated");
    const events = emittedEvents(escrowProgram.programId, tx);
    expect(eventNames(escrowProgram, events)).to.deep.equal(["released"]);
    const released = escrowProgram.coder.events.decode(
      events[0]!.toString("base64")
    )!.data as any;
    expect(Buffer.from(released.depositHash).equals(padded.depositHash)).to.be
      .true;
    expect(released.netAmount.eq(DEPOSIT_AMOUNT)).to.be.true;
    expect(released.mint.toBase58()).to.equal(mint.toBase58());
    // Anchor's decoder on the v4 IDL ignores the appended fields.
    const v4Released = new anchor.BorshCoder(V4_ESCROW_IDL).events.decode(
      events[0]!.toString("base64")
    )!.data as any;
    expect(Buffer.from(v4Released.quote_hash)).to.deep.equal(
      quoteHashFor(padded.depositHash)
    );
    // No surplus, so no account received one.
    expect(released.surplusTokenAccount.toBase58()).to.equal(
      PublicKey.default.toBase58()
    );
    const received = await provider.connection.getTokenAccountBalance(
      padded.recipientAta
    );
    expect(received.value.amount).to.equal(DEPOSIT_AMOUNT.toString());
  });

  it("18.2. A strict fulfillment behind a full log still records StrictFulfilled", async () => {
    const protocolConfig = await ensureFulfillmentProxyInitialized(
      fulfillmentProgram,
      provider
    );
    const { mint, authorityTokenAccount } = await setupMintAndFund();
    const to = Keypair.generate().publicKey;
    const quoteHash = createPaymentId();
    const fulfillIx = await fulfillmentProgram.methods
      .strictFulfillV2(
        ...createStrictFulfillArgs(
          quoteHash,
          DEPOSIT_AMOUNT,
          createStrictFulfillTimingArgs()
        )
      )
      .accountsPartial({
        protocolConfig,
        settler: authority.publicKey,
        payer: authority.publicKey,
        fromAta: authorityTokenAccount,
        toAta: await getAssociatedTokenAddress(mint, to),
        to,
        mint,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();

    const signature = await sendV0WithLookupTable(
      [maxComputeIx(), ...LOG_PADDING, fulfillIx],
      []
    );
    const tx = await getParsedTransaction(signature);

    expect(tx.meta?.logMessages).to.include("Log truncated");
    const events = emittedEvents(fulfillmentProgram.programId, tx);
    expect(eventNames(fulfillmentProgram, events)).to.deep.equal([
      "strictFulfilled",
    ]);
    // quote_hash is the first field after the discriminator.
    expect(events[0]!.subarray(8, 40).equals(quoteHash)).to.be.true;
  });

  it("18.3. Nobody else can run the event instruction", async () => {
    for (const { programId } of [escrowProgram, fulfillmentProgram]) {
      const forge = (pubkey: PublicKey, isSigner: boolean) =>
        simulate([
          new TransactionInstruction({
            programId,
            keys: [{ pubkey, isSigner, isWritable: false }],
            data: Buffer.concat([EVENT_IX_TAG, Buffer.alloc(8, 1)]),
          }),
        ]);
      const unsigned = await forge(eventAuthority(programId), false);
      expect(customCode(unsigned.err)).to.equal(2002); // ConstraintSigner
      const otherSigner = await forge(authority.publicKey, true);
      expect(customCode(otherSigner.err)).to.equal(2006); // ConstraintSeeds
    }
  });

  it("18.4. Missing or wrong event accounts never lose an event", async () => {
    for (const program of [
      escrowProgram,
      fulfillmentProgram,
    ] as Program<any>[]) {
      const [protocolConfig] = PublicKey.findProgramAddressSync(
        [Buffer.from("protocol_config")],
        program.programId
      );
      const { pauser } = await (program.account as any).protocolConfig.fetch(
        protocolConfig
      );
      const pause = await (program.methods as any)
        .pause()
        .accountsPartial({ pauser, protocolConfig })
        .instruction();
      const withKeys = (keys: typeof pause.keys) =>
        simulate([new TransactionInstruction({ ...pause, keys })]);
      const other = { ...pause.keys.at(-1)!, pubkey: MEMO_PROGRAM_ID };

      expect((await withKeys(pause.keys)).err).to.be.null;
      const missing = await withKeys(pause.keys.slice(0, -2));
      expect(customCode(missing.err)).to.equal(3005); // AccountNotEnoughKeys
      const wrongAuthority = await withKeys([
        ...pause.keys.slice(0, -2),
        other,
        pause.keys.at(-1)!,
      ]);
      expect(customCode(wrongAuthority.err)).to.equal(2012); // ConstraintAddress
      // Anchor does not check `program`: the self-call names the program's own id. A runtime that
      // needs the account refuses the call, any other records the event all the same.
      const wrongProgram = await withKeys([...pause.keys.slice(0, -1), other]);
      if (wrongProgram.err === null) {
        expect(simulatedEvents(program, wrongProgram)).to.deep.equal([
          "paused",
        ]);
      }
    }
  });

  it("18.5. initialize_protocol refuses another program's upgrade data", async () => {
    const escrowInit = await escrowProgram.methods
      .initializeProtocol(
        authority.publicKey,
        authority.publicKey,
        authority.publicKey,
        Array(32).fill(1),
        0
      )
      .accountsPartial({
        treasurer: authority.publicKey,
        authority: authority.publicKey,
        escrowProgram: fulfillmentProgram.programId,
        programData: getProgramDataAddress(fulfillmentProgram.programId),
      })
      .instruction();
    const proxyInit = await fulfillmentProgram.methods
      .initializeProtocol(authority.publicKey, authority.publicKey, 0)
      .accountsPartial({
        predecessorProxy: TEST_PREDECESSOR_PROXY,
        predecessorConfig: getProtocolConfigAddress(TEST_PREDECESSOR_PROXY),
        authority: authority.publicKey,
        fulfillmentProxyProgram: escrowProgram.programId,
        programData: getProgramDataAddress(escrowProgram.programId),
      })
      .instruction();
    for (const ix of [escrowInit, proxyInit]) {
      expect(customCode((await simulate([ix])).err)).to.equal(2012); // ConstraintAddress
    }
  });

  // Emitted by instructions other suites land and read back with `findProgramEvent` or, in suite 6,
  // `emittedEvents`. 18.1 reads Deposited.
  const READ_ELSEWHERE: Record<string, string[]> = {
    escrow: [
      "protocolInitialized",
      "deposited",
      "reserved",
      "released",
      "refunded",
      "defaultAdminTransferCanceled",
    ],
    proxy: [
      "protocolInitialized",
      "fulfilled",
      "strictFulfilled",
      "defaultAdminTransferCanceled",
    ],
  };

  it("18.6. Every other event of both programs is an inner instruction and not a log line", async () => {
    const escrowConfig = await ensureProtocolInitialized(
      escrowProgram,
      provider
    );
    const proxyConfig = await ensureFulfillmentProxyInitialized(
      fulfillmentProgram,
      provider
    );
    const escrowRoles = await escrowProgram.account.protocolConfig.fetch(
      escrowConfig
    );
    const proxyRoles = await fulfillmentProgram.account.protocolConfig.fetch(
      proxyConfig
    );
    const someone = PublicKey.unique();

    const adminSteps = async (
      program: Program<any>,
      roles: { defaultAdmin: PublicKey; pauser: PublicKey }
    ) => {
      const { defaultAdmin, pauser } = roles;
      const m = program.methods as any;
      return [
        await m.pause().accountsPartial({ pauser }).instruction(),
        await m.unpause().accountsPartial({ defaultAdmin }).instruction(),
        await m
          .setPauser(someone)
          .accountsPartial({ defaultAdmin })
          .instruction(),
        await m
          .setDefaultAdminDelaySeconds(0)
          .accountsPartial({ defaultAdmin })
          .instruction(),
        await m
          .beginDefaultAdminTransfer(someone)
          .accountsPartial({ defaultAdmin })
          .instruction(),
        await m
          .acceptDefaultAdminTransfer()
          .accountsPartial({ pendingAdmin: someone })
          .instruction(),
      ];
    };

    const { defaultAdmin, tokenConfigAuthority } = escrowRoles;
    const { mint, mintFeeConfig, authorityAta } =
      await setupToken2022MintAndFund(escrowProgram, provider, authority);
    const [escrowDelegate] = PublicKey.findProgramAddressSync(
      [ESCROW_DELEGATE_SEED, authority.publicKey.toBuffer(), mint.toBuffer()],
      escrowProgram.programId
    );
    const e = escrowProgram.methods;
    const mintAccounts = {
      tokenConfigAuthority,
      mintAccount: mint,
      mintFeeConfig: mintFeeConfig!,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    };
    const escrowSteps = [
      // Order matters: the delegate needs the mint, and the admin transfer ends the admin's role.
      [
        await e
          .createDelegate(
            someone,
            DELEGATE_CAPACITY,
            MAX_TRANSFER_SIZE,
            new anchor.BN(Math.floor(Date.now() / 1000) + 24 * 60 * 60)
          )
          .accountsPartial({
            authority: authority.publicKey,
            mint,
            escrowDelegate,
            authorityAta,
            payer: authority.publicKey,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .instruction(),
        await e
          .renounceDelegate()
          .accountsPartial({ escrowDelegate, delegateSigner: someone })
          .instruction(),
        await e
          .revokeDelegate()
          .accountsPartial({
            escrowDelegate,
            authority: authority.publicKey,
            allowedMint: mint,
            authorityAta,
            payer: authority.publicKey,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .instruction(),
      ],
      [
        await e
          .pinMintPermanentDelegate(PublicKey.default)
          .accountsPartial(mintAccounts)
          .instruction(),
        await e
          .setMintFeeConfig(
            new anchor.BN(0),
            new anchor.BN(0),
            new anchor.BN(0)
          )
          .accountsPartial(mintAccounts)
          .instruction(),
        await e
          .clearMintFeeConfig()
          .accountsPartial({
            tokenConfigAuthority,
            mintFeeConfig: mintFeeConfig!,
          })
          .instruction(),
        await e
          .disallowMint()
          .accountsPartial({
            tokenConfigAuthority,
            mintFeeConfig: mintFeeConfig!,
          })
          .instruction(),
      ],
      [
        await e
          .setTokenConfigAuthority(someone)
          .accountsPartial({ defaultAdmin })
          .instruction(),
        await e
          .setTreasurer()
          .accountsPartial({ defaultAdmin, newTreasurer: someone })
          .instruction(),
        ...(await adminSteps(escrowProgram, escrowRoles)),
      ],
    ];
    const unlisted = await setupToken2022MintAndFund(
      escrowProgram,
      provider,
      authority,
      { skipAllowlist: true }
    );
    escrowSteps.push([
      await e
        .allowMint(PublicKey.default)
        .accountsPartial({
          tokenConfigAuthority,
          mintAccount: unlisted.mint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .instruction(),
    ]);

    const p = fulfillmentProgram.methods;
    const proxyAdmin = { defaultAdmin: proxyRoles.defaultAdmin };
    const proxySteps = [
      [
        await p
          .addAuthorizedSettler(someone)
          .accountsPartial(proxyAdmin)
          .instruction(),
        await p
          .setEnforceSettlerAllowlist(true)
          .accountsPartial(proxyAdmin)
          .instruction(),
        await p
          .removeAuthorizedSettler(someone)
          .accountsPartial(proxyAdmin)
          .instruction(),
        ...(await adminSteps(fulfillmentProgram, proxyRoles)),
      ],
    ];

    for (const [key, program, groups] of [
      ["escrow", escrowProgram, escrowSteps],
      ["proxy", fulfillmentProgram, proxySteps],
    ] as [string, Program<any>, TransactionInstruction[][]][]) {
      const seen: string[] = [];
      for (const group of groups) {
        const result = await simulate(group);
        expect(result.err, JSON.stringify(result.logs)).to.be.null;
        expect(result.logs!.filter((l) => l.startsWith("Program data: "))).to.be
          .empty;
        seen.push(...simulatedEvents(program, result));
      }
      // From the IDL, so an event added without a line above fails here.
      const declared = (program.idl as Idl).events!.map((event) =>
        camel(event.name)
      );
      expect([...seen, ...READ_ELSEWHERE[key]!].sort()).to.deep.equal(
        declared.sort()
      );
    }
  });
});
