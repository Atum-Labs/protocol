import { AuthorityType, setAuthority } from "@solana/spl-token";
import v4Idl from "../../bindings/typescript/escrow-encoding/idl-history/v4/escrow.json";
import { configureMint } from "../scripts/mint-config";
import {
  anchor,
  escrowProgram,
  provider,
  expect,
  Keypair,
  PublicKey,
  SystemProgram,
  TOKEN_2022_PROGRAM_ID,
  createMint,
  ensureProtocolInitialized,
  getMintFeeConfigAddress,
  getParsedTransaction,
  setupToken2022MintAndFund,
} from "./helpers";

describe("18. Mint config script", () => {
  const admin = provider.wallet.payer as Keypair;
  let protocolConfig: PublicKey;

  before(async () => {
    protocolConfig = await ensureProtocolInitialized(escrowProgram, provider);
  });

  const newMint = () =>
    createMint(provider.connection, admin, admin.publicKey, null, 6);

  const feeConfig = (mint: PublicKey) =>
    getMintFeeConfigAddress(mint, escrowProgram.programId);

  function configure(
    mint: PublicKey,
    feePercentage6: number,
    permanentDelegate: PublicKey | null = null
  ) {
    return configureMint({
      program: escrowProgram,
      protocolConfig,
      mint,
      mintFeeConfig: feeConfig(mint),
      feePercentage6,
      minFee6: 0,
      maxFee6: 250_000_000,
      pinsDelegate: true,
      permanentDelegate,
    });
  }

  // The escrow instructions each transaction ran, in order.
  async function instructionsOf(signatures: string[]) {
    return Promise.all(
      signatures.map(async (signature) => {
        const tx = await getParsedTransaction(signature);
        return tx!
          .meta!.logMessages!.filter((l) =>
            l.startsWith("Program log: Instruction: ")
          )
          .map((l) => l.replace("Program log: Instruction: ", ""));
      })
    );
  }

  async function expectConfig(
    mint: PublicKey,
    feePercentage6: number,
    permanentDelegate = PublicKey.default
  ) {
    const config = await escrowProgram.account.mintFeeConfig.fetch(
      feeConfig(mint)
    );
    expect(config.feePercentage6.toNumber()).to.equal(feePercentage6);
    expect(config.minFee6.toNumber()).to.equal(0);
    expect(config.maxFee6.toNumber()).to.equal(250_000_000);
    expect(config.permanentDelegate.toBase58()).to.equal(
      permanentDelegate.toBase58()
    );
  }

  it("18.1 allows a new mint and sets its fees in one transaction", async () => {
    const mint = await newMint();
    expect(await instructionsOf(await configure(mint, 20_000))).to.deep.equal([
      ["AllowMint", "SetMintFeeConfig"],
    ]);
    await expectConfig(mint, 20_000);
  });

  it("18.2 re-allows a disallowed mint and sets its fees in one transaction", async () => {
    const mint = await newMint();
    await configure(mint, 20_000);
    await escrowProgram.methods
      .disallowMint()
      .accountsPartial({
        tokenConfigAuthority: admin.publicKey,
        protocolConfig,
        mintFeeConfig: feeConfig(mint),
      })
      .rpc();
    expect(await instructionsOf(await configure(mint, 30_000))).to.deep.equal([
      ["AllowMint", "SetMintFeeConfig"],
    ]);
    await expectConfig(mint, 30_000);
  });

  it("18.3 leaves the mint disallowed when its fees are refused", async () => {
    const mint = await newMint();
    let err: unknown;
    try {
      await configure(mint, 100_000_001);
    } catch (e) {
      err = e;
    }
    expect(err, "a fee above 100% must be refused").to.exist;
    expect(await provider.connection.getAccountInfo(feeConfig(mint))).to.equal(
      null
    );
  });

  it("18.4 only updates the fees of a mint that is already allowed", async () => {
    const mint = await newMint();
    await configure(mint, 20_000);
    expect(await instructionsOf(await configure(mint, 30_000))).to.deep.equal([
      ["SetMintFeeConfig"],
    ]);
    await expectConfig(mint, 30_000);
  });

  it("18.5 pins the permanent delegate, and re-pins it before the fees when it changed", async () => {
    const [first, second] = [Keypair.generate(), Keypair.generate()];
    const { mint } = await setupToken2022MintAndFund(
      escrowProgram,
      provider,
      admin,
      { permanentDelegate: first.publicKey, skipAllowlist: true }
    );
    expect(
      await instructionsOf(await configure(mint, 20_000, first.publicKey))
    ).to.deep.equal([["AllowMint", "SetMintFeeConfig"]]);
    await expectConfig(mint, 20_000, first.publicKey);

    await setAuthority(
      provider.connection,
      admin,
      mint,
      first,
      AuthorityType.PermanentDelegate,
      second.publicKey,
      [],
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    expect(
      await instructionsOf(await configure(mint, 30_000, second.publicKey))
    ).to.deep.equal([["PinMintPermanentDelegate"], ["SetMintFeeConfig"]]);
    await expectConfig(mint, 30_000, second.publicKey);
  });

  it("18.6 allows a mint on a v4 escrow, which takes no delegate", async () => {
    const sent: anchor.web3.Transaction[] = [];
    const v4Provider = {
      publicKey: admin.publicKey,
      connection: { getAccountInfo: async () => null },
      sendAndConfirm: async (tx: anchor.web3.Transaction) => {
        sent.push(tx);
        return "signature";
      },
    } as unknown as anchor.Provider;
    const mint = Keypair.generate().publicKey;
    await configureMint({
      program: new anchor.Program(v4Idl as anchor.Idl, v4Provider),
      protocolConfig,
      mint,
      mintFeeConfig: feeConfig(mint),
      feePercentage6: 20_000,
      minFee6: 0,
      maxFee6: 250_000_000,
      pinsDelegate: false,
      permanentDelegate: null,
    });
    expect(sent.length).to.equal(1);
    // allow_mint is its discriminator alone, set_mint_fee_config adds three u64 fees.
    expect(sent[0]!.instructions.map((ix) => ix.data.length)).to.deep.equal([
      8, 32,
    ]);
  });

  it("18.7 allows a mint whose MintFeeConfig was pre-funded, in one transaction with its fees", async () => {
    const mint = await newMint();
    // Anyone can send SOL to the address before the program creates the account.
    await provider.sendAndConfirm(
      new anchor.web3.Transaction().add(
        SystemProgram.transfer({
          fromPubkey: admin.publicKey,
          toPubkey: feeConfig(mint),
          lamports: await provider.connection.getMinimumBalanceForRentExemption(
            0
          ),
        })
      )
    );
    const before = await provider.connection.getAccountInfo(feeConfig(mint));
    expect(before!.owner.equals(SystemProgram.programId)).to.equal(true);
    expect(before!.data.length).to.equal(0);

    expect(await instructionsOf(await configure(mint, 20_000))).to.deep.equal([
      ["AllowMint", "SetMintFeeConfig"],
    ]);
    await expectConfig(mint, 20_000);
  });
});
