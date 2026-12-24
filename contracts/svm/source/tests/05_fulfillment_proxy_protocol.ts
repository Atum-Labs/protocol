import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { FulfillmentProxy } from "../target/types/fulfillment_proxy";
import {
  expect,
  expectUnauthorized,
  findProgramEvent,
  Keypair,
  PublicKey,
  SystemProgram,
  getProtocolConfigAddress,
  getProgramDataAddress,
  pauserKeypair,
  fundPauser,
  generateFundedKeypair,
  provider,
  TEST_PREDECESSOR_PROXY,
  ensureProtocolInitialized,
  escrowProgram,
  expectAnchorError,
} from "./helpers";

describe("5. Fulfillment Proxy Protocol", () => {
  const program = anchor.workspace
    .FulfillmentProxy as Program<FulfillmentProxy>;

  const protocolConfig = getProtocolConfigAddress(program.programId);
  const programData = getProgramDataAddress(program.programId);

  it("5.1 Reject initialize_protocol by non-upgrade authority", async () => {
    const randomSigner = await generateFundedKeypair();

    try {
      await program.methods
        .initializeProtocol(
          provider.wallet.publicKey,
          pauserKeypair.publicKey,
          0
        )
        .accountsPartial({
          predecessorProxy: TEST_PREDECESSOR_PROXY,
          predecessorConfig: getProtocolConfigAddress(TEST_PREDECESSOR_PROXY),
          authority: randomSigner.publicKey,
          protocolConfig,
          fulfillmentProxyProgram: program.programId,
          programData,
          systemProgram: SystemProgram.programId,
        })
        .signers([randomSigner])
        .rpc();

      expect.fail("Should have thrown Unauthorized");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.message).to.include(
        "Unauthorized"
      );
    }
  });

  it("rejects a predecessor that is not another initialized proxy", async () => {
    // Not a proxy, this proxy, a wallet, and the escrow, whose config has the same seed and name.
    await ensureProtocolInitialized(escrowProgram, provider);
    for (const predecessor of [
      SystemProgram.programId,
      program.programId,
      provider.wallet.publicKey,
      escrowProgram.programId,
    ]) {
      let failure: any;
      try {
        await program.methods
          .initializeProtocol(provider.wallet.publicKey, pauserKeypair.publicKey, 0)
          .accountsPartial({
            predecessorProxy: predecessor,
            predecessorConfig: getProtocolConfigAddress(predecessor),
            authority: provider.wallet.publicKey,
            protocolConfig,
            fulfillmentProxyProgram: program.programId,
            programData,
            systemProgram: SystemProgram.programId,
          })
          .rpc();
      } catch (err: any) {
        failure = err;
      }
      expect(failure?.error?.errorCode?.code).to.equal("InvalidPredecessorProxy");
    }
    expect(await provider.connection.getAccountInfo(protocolConfig)).to.be.null;
  });

  it("5.1b rejects unset roles at initialization", async () => {
    for (const { admin, pauser } of [
      { admin: PublicKey.default, pauser: pauserKeypair.publicKey },
      { admin: provider.wallet.publicKey, pauser: PublicKey.default },
    ]) {
      await expectAnchorError(
        program.methods
          .initializeProtocol(admin, pauser, 0)
          .accountsPartial({
            predecessorProxy: TEST_PREDECESSOR_PROXY,
            predecessorConfig: getProtocolConfigAddress(TEST_PREDECESSOR_PROXY),
            authority: provider.wallet.publicKey,
            protocolConfig,
            fulfillmentProxyProgram: program.programId,
            programData,
            systemProgram: SystemProgram.programId,
          })
          .rpc(),
        "RoleAccountNotSet"
      );
    }
  });

  it("5.2 Initialize ProtocolConfig by upgrade authority", async () => {
    await fundPauser(provider);

    const signature = await program.methods
      .initializeProtocol(
        provider.wallet.publicKey, // default_admin
        pauserKeypair.publicKey, // pauser
        0 // default_admin_delay_seconds
      )
      .accountsPartial({
        predecessorProxy: TEST_PREDECESSOR_PROXY,
        predecessorConfig: getProtocolConfigAddress(TEST_PREDECESSOR_PROXY),
        authority: provider.wallet.publicKey,
        protocolConfig,
        fulfillmentProxyProgram: program.programId,
        programData,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const initialized = await findProgramEvent(
      program,
      signature,
      "ProtocolInitialized"
    );
    expect(initialized.pauser.equals(pauserKeypair.publicKey)).to.equal(true);
    expect(initialized.predecessorProxy.toBase58()).to.equal(
      TEST_PREDECESSOR_PROXY.toBase58()
    );

    const config = await program.account.protocolConfig.fetch(protocolConfig);
    expect(config.defaultAdmin.toString()).to.equal(
      provider.wallet.publicKey.toString()
    );
    expect(config.pauser.toString()).to.equal(
      pauserKeypair.publicKey.toString()
    );
    expect(config.predecessorProxy.equals(TEST_PREDECESSOR_PROXY)).to.equal(true);
    expect(config.paused).to.equal(false);
    expect(config.defaultAdminDelaySeconds).to.equal(0);
    expect(config.pendingDefaultAdmin).to.be.null;
    expect(config.pendingDefaultAdminAcceptAfterTs).to.be.null;
  });

  it("5.2b rejects unset roles after initialization", async () => {
    for (const call of [
      program.methods.setPauser(PublicKey.default),
      program.methods.beginDefaultAdminTransfer(PublicKey.default),
    ]) {
      await expectAnchorError(
        call
          .accountsPartial({
            defaultAdmin: provider.wallet.publicKey,
            protocolConfig,
          })
          .rpc(),
        "RoleAccountNotSet"
      );
    }
  });

  it("5.3 Reject duplicate initialization", async () => {
    try {
      await program.methods
        .initializeProtocol(
          provider.wallet.publicKey,
          pauserKeypair.publicKey,
          0
        )
        .accountsPartial({
          predecessorProxy: TEST_PREDECESSOR_PROXY,
          predecessorConfig: getProtocolConfigAddress(TEST_PREDECESSOR_PROXY),
          authority: provider.wallet.publicKey,
          protocolConfig,
          fulfillmentProxyProgram: program.programId,
          programData,
          systemProgram: SystemProgram.programId,
        })
        .rpc();

      expect.fail("Should have thrown AlreadyInitialized");
    } catch (err: any) {
      expect(err.error?.errorCode?.code).to.equal("AlreadyInitialized");
    }
  });

  const pauseAs = (signer: PublicKey, signers: Keypair[]) =>
    program.methods
      .pause()
      .accountsPartial({ pauser: signer, protocolConfig })
      .signers(signers)
      .rpc();

  const unpauseAs = (signer: PublicKey, signers: Keypair[]) =>
    program.methods
      .unpause()
      .accountsPartial({ defaultAdmin: signer, protocolConfig })
      .signers(signers)
      .rpc();

  const expectPaused = async (paused: boolean) => {
    const config = await program.account.protocolConfig.fetch(protocolConfig);
    expect(config.paused).to.equal(paused);
  };

  it("5.4 Pause by pauser or default_admin, unpause by default_admin only", async () => {
    const randomSigner = await generateFundedKeypair();

    await expectUnauthorized(pauseAs(randomSigner.publicKey, [randomSigner]));
    await expectPaused(false);

    const byPauser = await pauseAs(pauserKeypair.publicKey, [pauserKeypair]);
    await expectPaused(true);
    const pauserEvent = await findProgramEvent(program, byPauser, "paused");
    expect(pauserEvent.by.toBase58()).to.equal(
      pauserKeypair.publicKey.toBase58()
    );

    await expectUnauthorized(unpauseAs(randomSigner.publicKey, [randomSigner]));
    await expectUnauthorized(
      unpauseAs(pauserKeypair.publicKey, [pauserKeypair])
    );
    await expectPaused(true);

    const unpaused = await unpauseAs(provider.wallet.publicKey, []);
    await expectPaused(false);
    const unpausedEvent = await findProgramEvent(program, unpaused, "unpaused");
    expect(unpausedEvent.by.toBase58()).to.equal(
      provider.wallet.publicKey.toBase58()
    );

    const paused = await pauseAs(provider.wallet.publicKey, []);
    await expectPaused(true);
    const pausedEvent = await findProgramEvent(program, paused, "paused");
    expect(pausedEvent.by.toBase58()).to.equal(
      provider.wallet.publicKey.toBase58()
    );
    await unpauseAs(provider.wallet.publicKey, []);
  });

  it("5.5 Rotate pauser while paused (recovery)", async () => {
    const newPauser = await generateFundedKeypair();

    await program.methods
      .pause()
      .accountsPartial({
        pauser: pauserKeypair.publicKey,
        protocolConfig,
      })
      .signers([pauserKeypair])
      .rpc();

    // Admin can rotate pauser while paused.
    await program.methods
      .setPauser(newPauser.publicKey)
      .accountsPartial({
        defaultAdmin: provider.wallet.publicKey,
        protocolConfig,
      })
      .rpc();

    // Neither the old nor the new pauser can unpause.
    await expectUnauthorized(
      unpauseAs(pauserKeypair.publicKey, [pauserKeypair])
    );
    await expectUnauthorized(unpauseAs(newPauser.publicKey, [newPauser]));
    await expectPaused(true);

    await unpauseAs(provider.wallet.publicKey, []);

    // The pause right moved to the new pauser.
    await expectUnauthorized(pauseAs(pauserKeypair.publicKey, [pauserKeypair]));
    await expectPaused(false);
    await pauseAs(newPauser.publicKey, [newPauser]);
    await expectPaused(true);
    await unpauseAs(provider.wallet.publicKey, []);

    // Restore pauser for later suites.
    await program.methods
      .setPauser(pauserKeypair.publicKey)
      .accountsPartial({
        defaultAdmin: provider.wallet.publicKey,
        protocolConfig,
      })
      .rpc();

    const config = await program.account.protocolConfig.fetch(protocolConfig);
    expect(config.pauser.toBase58()).to.equal(
      pauserKeypair.publicKey.toBase58()
    );
    expect(config.paused).to.equal(false);
  });

  it("5.6 Reject set_pauser by non-admin", async () => {
    const randomSigner = await generateFundedKeypair();

    try {
      await program.methods
        .setPauser(randomSigner.publicKey)
        .accountsPartial({
          defaultAdmin: randomSigner.publicKey,
          protocolConfig,
        })
        .signers([randomSigner])
        .rpc();
      expect.fail("Should have thrown Unauthorized");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.message).to.include(
        "Unauthorized"
      );
    }
  });

  it("5.7 Reject set_default_admin_delay_seconds by non-admin", async () => {
    const randomSigner = await generateFundedKeypair();

    try {
      await program.methods
        .setDefaultAdminDelaySeconds(60)
        .accountsPartial({
          defaultAdmin: randomSigner.publicKey,
          protocolConfig,
        })
        .signers([randomSigner])
        .rpc();
      expect.fail("Should have thrown Unauthorized");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.message).to.include(
        "Unauthorized"
      );
    }
  });

  it("5.8 Reject begin_default_admin_transfer by non-admin", async () => {
    const randomSigner = await generateFundedKeypair();

    try {
      await program.methods
        .beginDefaultAdminTransfer(randomSigner.publicKey)
        .accountsPartial({
          defaultAdmin: randomSigner.publicKey,
          protocolConfig,
        })
        .signers([randomSigner])
        .rpc();
      expect.fail("Should have thrown Unauthorized");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.message).to.include(
        "Unauthorized"
      );
    }
  });
});
