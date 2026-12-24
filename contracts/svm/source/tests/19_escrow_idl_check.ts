import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { deflateSync, gzipSync } from "node:zlib";
import type { Connection } from "@solana/web3.js";
import {
  assertEscrowIdlMatchesRepo,
  escrowVersion,
  readRepoEscrowIdl,
} from "../scripts/escrow-idl-check";
import {
  fetchMetadataIdl,
  idlMetadataAddress,
} from "../scripts/solana-admin-utils";
import {
  escrowProgram,
  provider,
  expect,
  Keypair,
  PublicKey,
  createMint,
  ensureProtocolInitialized,
  getMintFeeConfigAddress,
} from "./helpers";

type Idl = any;

const SOURCE_ROOT = path.resolve(__dirname, "..");
const SVM_ROOT = path.resolve(SOURCE_ROOT, "..");

const named = (entries: Idl[], name: string) =>
  entries.find((entry) => entry.name === name);

describe("19. Escrow IDL check", () => {
  const admin = provider.wallet.payer as Keypair;
  const repoIdl = () => readRepoEscrowIdl(SVM_ROOT, "v5") as Idl;

  before(async () => {
    const config = await ensureProtocolInitialized(escrowProgram, provider);
    // The script reads this account at finalized commitment.
    while (!(await provider.connection.getAccountInfo(config, "finalized"))) {
      await new Promise((done) => setTimeout(done, 400));
    }
  });

  const METADATA_PROGRAM = new PublicKey(
    "ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S"
  );

  // Program Metadata account: a 96 byte header, then the data.
  function metadataAccountData(idl: Idl, compression = 2): Buffer {
    const text = Buffer.from(JSON.stringify(idl));
    const data = [text, gzipSync(text), deflateSync(text)][compression]!;
    const header = Buffer.alloc(96);
    header[0] = 2;
    escrowProgram.programId.toBuffer().copy(header, 1);
    header[65] = 1;
    header[66] = 1;
    header.write("idl", 67);
    header.set([1, compression, 1, 0], 83);
    header.writeUInt32LE(data.length, 87);
    return Buffer.concat([header, data]);
  }

  // The account Anchor 0.32.1 used: discriminator, authority, length, zlib data.
  function idlAccountData(idl: Idl): Buffer {
    const data = deflateSync(Buffer.from(JSON.stringify(idl)));
    const length = Buffer.alloc(4);
    length.writeUInt32LE(data.length);
    return Buffer.concat([Buffer.alloc(40), length, data]);
  }

  // Runs configure-token against the local validator, with `idl` served from the metadata account
  // and `oldIdl` from the account Anchor 0.32.1 used.
  async function runConfigureToken(
    { idl, oldIdl }: { idl?: Idl; oldIdl?: Idl },
    mint: PublicKey
  ) {
    const [base] = PublicKey.findProgramAddressSync(
      [],
      escrowProgram.programId
    );
    const oldAddress = await PublicKey.createWithSeed(
      base,
      "anchor:idl",
      escrowProgram.programId
    );
    const served = new Map<string, { data: Buffer; owner: PublicKey } | null>([
      [
        idlMetadataAddress(escrowProgram.programId).toBase58(),
        idl && { data: metadataAccountData(idl), owner: METADATA_PROGRAM },
      ],
      [
        oldAddress.toBase58(),
        oldIdl && {
          data: idlAccountData(oldIdl),
          owner: escrowProgram.programId,
        },
      ],
    ]);
    const methods: string[] = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString();
      const call = JSON.parse(body);
      methods.push(call.method);
      res.setHeader("content-type", "application/json");
      if (call.method === "getAccountInfo" && served.has(call.params[0])) {
        const account = served.get(call.params[0]);
        const value = account
          ? {
              data: [account.data.toString("base64"), "base64"],
              executable: false,
              lamports: 1,
              owner: account.owner.toBase58(),
              rentEpoch: 0,
            }
          : null;
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: call.id,
            result: { context: { slot: 1 }, value },
          })
        );
        return;
      }
      const upstream = await fetch(provider.connection.rpcEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      res.end(await upstream.text());
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const ws = new URL(provider.connection.rpcEndpoint);
      ws.protocol = "ws:";
      ws.port = String(Number(ws.port) + 1);
      const result = await new Promise<{ code: number; output: string }>(
        (done) =>
          execFile(
            path.join(SOURCE_ROOT, "node_modules/.bin/ts-node"),
            [
              "scripts/configure-token.ts",
              ...["--keypair", process.env.ANCHOR_WALLET!],
              ...["--mint", mint.toBase58(), "--rpc", rpc],
              ...["--fee-percentage", "20000"],
              ...["--min-fee", "0", "--max-fee", "250000000"],
            ],
            {
              cwd: SOURCE_ROOT,
              env: { ...process.env, SOLANA_WS_URL: ws.toString() },
            },
            (err, stdout, stderr) =>
              done({
                code: err ? Number(err.code ?? 1) : 0,
                output: stdout + stderr,
              })
          )
      );
      return { ...result, methods };
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  const newMint = () =>
    createMint(provider.connection, admin, admin.publicKey, null, 6);

  it("19.1 configure-token signs from the repo IDL when the checked definitions match", async () => {
    const mint = await newMint();
    const idl = repoIdl();
    // Anchor would read this entry as allow_mint too, and the last one wins.
    idl.instructions.push({
      ...named(idl.instructions, "allow_mint"),
      name: "allowMint",
      discriminator: [9, 9, 9, 9, 9, 9, 9, 9],
    });
    const { code, output } = await runConfigureToken({ idl }, mint);
    expect(code, output).to.equal(0);
    const config = await escrowProgram.account.mintFeeConfig.fetch(
      getMintFeeConfigAddress(mint, escrowProgram.programId)
    );
    expect(config.feePercentage6.toNumber()).to.equal(20_000);
    expect(config.maxFee6.toNumber()).to.equal(250_000_000);
  });

  it("19.2 configure-token stops before signing when the IDL differs", async () => {
    const mint = await newMint();
    const idl = repoIdl();
    named(idl.instructions, "allow_mint").accounts[3].signer = true;
    // The old account still matches, so stopping proves the metadata account is the one compared.
    const { code, output, methods } = await runConfigureToken(
      { idl, oldIdl: repoIdl() },
      mint
    );
    expect(code).to.not.equal(0);
    expect(output).to.contain("allow_mint (instructions)");
    expect(methods).to.include("getAccountInfo");
    expect(methods).to.not.include("sendTransaction");
  });

  const changes: [string, (idl: Idl) => void][] = [
    [
      "allow_mint (instructions)",
      (idl) => (named(idl.instructions, "allow_mint").args = []),
    ],
    [
      "set_mint_fee_config (instructions)",
      (idl) => named(idl.instructions, "set_mint_fee_config").args.reverse(),
    ],
    [
      "pin_mint_permanent_delegate (instructions)",
      (idl) =>
        (idl.instructions = idl.instructions.filter(
          (ix: Idl) => ix.name !== "pin_mint_permanent_delegate"
        )),
    ],
    [
      "MintFeeConfig (accounts)",
      (idl) => (named(idl.accounts, "MintFeeConfig").discriminator[0] ^= 1),
    ],
    [
      "MintFeeConfig (types)",
      (idl) => named(idl.types, "MintFeeConfig").type.fields.pop(),
    ],
    [
      "ProtocolConfig (accounts)",
      (idl) => (named(idl.accounts, "ProtocolConfig").discriminator[0] ^= 1),
    ],
    [
      "ProtocolConfig (types)",
      (idl) => named(idl.types, "ProtocolConfig").type.fields.reverse(),
    ],
    [
      "allow_mint (instructions)",
      (idl) =>
        idl.instructions.push({
          ...named(idl.instructions, "allow_mint"),
          args: [],
        }),
    ],
  ];

  it("19.3 names the one definition that differs", () => {
    for (const [name, change] of changes) {
      const idl = repoIdl();
      change(idl);
      expect(() => assertEscrowIdlMatchesRepo(idl, repoIdl(), "v5")).to.throw(
        `escrow.json in: ${name}. Nothing`
      );
    }
  });

  it("19.4 accepts another address, other docs and changes outside the definitions", () => {
    const idl = repoIdl();
    idl.address = PublicKey.default.toBase58();
    named(idl.types, "MintFeeConfig").docs = ["Other text"];
    idl.instructions = idl.instructions.filter(
      (ix: Idl) => ix.name !== "deposit"
    );
    assertEscrowIdlMatchesRepo(idl, repoIdl(), "v5");
  });

  it("19.5 takes v4 only for the escrow deployments-v4.json records", async () => {
    const deployments = JSON.parse(
      fs.readFileSync(path.join(SVM_ROOT, "deployments-v4.json"), "utf-8")
    );
    const genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
    const connection = { getGenesisHash: async () => genesis } as Connection;
    const v4 = new PublicKey(
      deployments[genesis.slice(0, 32)].contracts.Escrow
    );
    expect(await escrowVersion(connection, SVM_ROOT, v4)).to.equal("v4");
    expect(
      await escrowVersion(connection, SVM_ROOT, Keypair.generate().publicKey)
    ).to.equal("v5");
  });

  it("19.6 configure-token reads the older IDL account when there is no metadata account", async () => {
    const mint = await newMint();
    const { code, output } = await runConfigureToken(
      { oldIdl: repoIdl() },
      mint
    );
    expect(code, output).to.equal(0);
    const changed = repoIdl();
    named(changed.instructions, "allow_mint").args = [];
    const stopped = await runConfigureToken({ oldIdl: changed }, mint);
    expect(stopped.code).to.not.equal(0);
    expect(stopped.output).to.contain("allow_mint (instructions)");
  });

  it("19.7 reads each compression and refuses a metadata account it cannot trust", async () => {
    const read = (data: Buffer | null, owner = METADATA_PROGRAM) =>
      fetchMetadataIdl(
        {
          getAccountInfo: async () => data && { data, owner },
        } as unknown as Connection,
        escrowProgram.programId
      );
    expect(await read(null)).to.equal(null);
    for (const compression of [0, 1, 2]) {
      expect(await read(metadataAccountData(repoIdl(), compression))).to.eql(
        repoIdl()
      );
    }
    // Some writers leave the format byte unset.
    const noFormat = metadataAccountData(repoIdl());
    noFormat[85] = 0;
    expect(await read(noFormat)).to.eql(repoIdl());
    // Spare bytes after the data are not part of it.
    const padded = Buffer.concat([
      metadataAccountData(repoIdl(), 0),
      Buffer.alloc(32),
    ]);
    expect(await read(padded)).to.eql(repoIdl());

    const refuses = async (data: Buffer, reason: string, owner?: PublicKey) => {
      const error = await read(data, owner).then(
        () => undefined,
        (e: Error) => e
      );
      expect(error?.message).to.contain(reason);
    };
    const withByte = (offset: number, value: number) => {
      const data = metadataAccountData(repoIdl());
      data[offset] = value;
      return data;
    };
    const good = metadataAccountData(repoIdl());
    await refuses(good, "not owned", escrowProgram.programId);
    await refuses(good.subarray(0, 95), "does not hold metadata");
    await refuses(withByte(0, 1), "does not hold metadata");
    await refuses(withByte(1, good[1]! ^ 1), "does not hold metadata");
    for (const [offset, value] of [
      [83, 3],
      [84, 3],
      [86, 1],
    ] as const) {
      await refuses(withByte(offset, value), "does not store the IDL as text");
    }
    await refuses(good.subarray(0, good.length - 1), "is truncated");
  });
});
