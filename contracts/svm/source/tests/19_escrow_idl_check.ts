import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { deflateSync } from "node:zlib";
import type { Connection } from "@solana/web3.js";
import {
  assertEscrowIdlMatchesRepo,
  escrowVersion,
  readRepoEscrowIdl,
} from "../scripts/escrow-idl-check";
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

  // Anchor's IDL account: discriminator, authority, length, zlib data.
  function idlAccountData(idl: Idl): Buffer {
    const data = deflateSync(Buffer.from(JSON.stringify(idl)));
    const length = Buffer.alloc(4);
    length.writeUInt32LE(data.length);
    return Buffer.concat([Buffer.alloc(40), length, data]);
  }

  // Runs configure-token against the local validator, with `idl` served as the escrow's IDL account.
  async function runConfigureToken(idl: Idl, mint: PublicKey) {
    const [base] = PublicKey.findProgramAddressSync(
      [],
      escrowProgram.programId
    );
    const idlAddress = (
      await PublicKey.createWithSeed(
        base,
        "anchor:idl",
        escrowProgram.programId
      )
    ).toBase58();
    const methods: string[] = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString();
      const call = JSON.parse(body);
      methods.push(call.method);
      res.setHeader("content-type", "application/json");
      if (call.method === "getAccountInfo" && call.params[0] === idlAddress) {
        const value = {
          data: [idlAccountData(idl).toString("base64"), "base64"],
          executable: false,
          lamports: 1,
          owner: escrowProgram.programId.toBase58(),
          rentEpoch: 0,
        };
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
    const { code, output } = await runConfigureToken(idl, mint);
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
    const { code, output, methods } = await runConfigureToken(idl, mint);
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
});
