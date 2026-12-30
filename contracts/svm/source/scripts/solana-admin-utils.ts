import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";

import * as anchor from "@coral-xyz/anchor";
import {
  type AccountInfo,
  Connection,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";

export type SolanaProgramName = "escrow" | "fulfillment_proxy";

const PROGRAM_LABELS: Record<SolanaProgramName, string> = {
  escrow: "Escrow",
  fulfillment_proxy: "Fulfillment Proxy",
};

const KNOWN_GENESIS_CLUSTERS: Record<string, string> = {
  "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d": "mainnet",
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: "devnet",
  "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY": "testnet",
};

/** Refuses a cluster label that does not match the genesis hash the RPC endpoint reports. */
export function assertClusterLabel(label: string, genesisHash: string): void {
  const actual = KNOWN_GENESIS_CLUSTERS[genesisHash] ?? "localnet";
  if (label !== actual) {
    throw new Error(
      `ESCROW_CLUSTER_ID is "${label}", but genesis hash ${genesisHash} is ${actual}.`
    );
  }
}

export type VerifiedProgramInfo = {
  cluster: string;
  label: string;
  programId: PublicKey;
  protocolConfig: PublicKey;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  idl: any;
  // The IDL stored with the deployed program, which describes what the live program accepts.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onchainIdl: any;
  // The account that served `onchainIdl` and the key that can rewrite it.
  idlAccount: IdlAccount;
};

export type IdlAccount = {
  address: PublicKey;
  kind: "program-metadata" | "anchor-idl";
  // program-metadata: the delegated authority, null when only the upgrade authority can write.
  // anchor-idl: the only key that can write it, independent of the upgrade authority.
  authority: PublicKey | null;
  // Nobody can write it: an immutable metadata account, or an erased anchor-idl authority.
  frozen: boolean;
};

function inferClusterHintFromRpcUrl(rpcUrl: string): string | null {
  const lower = rpcUrl.toLowerCase();
  if (lower.includes("mainnet")) return "mainnet";
  if (lower.includes("testnet")) return "testnet";
  if (lower.includes("devnet")) return "devnet";
  if (
    lower.includes("localnet") ||
    lower.includes("localhost") ||
    lower.includes("127.0.0.1") ||
    lower.includes("0.0.0.0")
  ) {
    return "localnet";
  }
  return null;
}

export async function resolveAnchorCluster(
  connection: Connection,
  rpcUrl: string
): Promise<string> {
  const urlHint = inferClusterHintFromRpcUrl(rpcUrl);
  const genesisHash = await connection.getGenesisHash();
  const genesisCluster = KNOWN_GENESIS_CLUSTERS[genesisHash];

  if (genesisCluster) {
    if (urlHint && urlHint !== genesisCluster) {
      throw new Error(
        `RPC URL suggests ${urlHint}, but genesis hash ${genesisHash} is ${genesisCluster}. Aborting before selecting an Anchor.toml program ID.`
      );
    }
    return genesisCluster;
  }

  if (urlHint === "localnet") {
    return "localnet";
  }

  throw new Error(
    `Unknown Solana genesis hash ${genesisHash} for RPC URL ${rpcUrl}. Aborting before selecting an Anchor.toml program ID.`
  );
}

function readAnchorTomlProgramIds(
  repoRoot: string,
  cluster: string
): Record<string, string> {
  const anchorTomlPath = path.join(repoRoot, "Anchor.toml");
  const lines = fs.readFileSync(anchorTomlPath, "utf-8").split(/\r?\n/);
  const section = `[programs.${cluster}]`;
  const ids: Record<string, string> = {};
  let inSection = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*/, "").trim();
    if (!line) continue;

    if (line.startsWith("[") && line.endsWith("]")) {
      if (inSection) break;
      inSection = line === section;
      continue;
    }

    if (!inSection) continue;

    const match =
      line.match(/^([A-Za-z0-9_]+)\s*=\s*"([^"]+)"$/) ??
      line.match(
        /^([A-Za-z0-9_]+)\s*=\s*\{[^}]*address\s*=\s*"([^"]+)"[^}]*\}$/
      );
    if (match) {
      ids[match[1]!] = match[2]!;
    }
  }

  if (Object.keys(ids).length === 0) {
    throw new Error(`No ${section} program IDs found in ${anchorTomlPath}`);
  }

  return ids;
}

function readIdl(repoRoot: string, programName: SolanaProgramName): unknown {
  const idlPath = path.join(repoRoot, "target", "idl", `${programName}.json`);
  return JSON.parse(fs.readFileSync(idlPath, "utf-8"));
}

function idlAddress(idl: unknown, source: string): string {
  if (typeof idl !== "object" || idl === null) {
    throw new Error(`${source} IDL is not an object`);
  }
  const maybeAddress = (idl as { address?: unknown }).address;
  if (typeof maybeAddress !== "string") {
    throw new Error(`${source} IDL is missing mandatory address field`);
  }
  return maybeAddress;
}

function idlName(idl: unknown): string | undefined {
  if (typeof idl !== "object" || idl === null) return undefined;
  const rootName = (idl as { name?: unknown }).name;
  if (typeof rootName === "string") return rootName;
  const metadata = (idl as { metadata?: { name?: unknown } }).metadata;
  return typeof metadata?.name === "string" ? metadata.name : undefined;
}

const PROGRAM_METADATA_ID = new PublicKey(
  "ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S"
);
const METADATA_HEADER_LENGTH = 96;

/** Where Anchor 1.x stores a program's IDL. Only the program's upgrade authority can create it. */
export function idlMetadataAddress(programId: PublicKey): PublicKey {
  const seed = Buffer.alloc(16);
  seed.write("idl");
  return PublicKey.findProgramAddressSync(
    [programId.toBuffer(), seed],
    PROGRAM_METADATA_ID
  )[0];
}

/** Where Anchor 0.32.1 and older store a program's IDL. */
export async function legacyIdlAddress(
  programId: PublicKey
): Promise<PublicKey> {
  const [base] = PublicKey.findProgramAddressSync([], programId);
  return PublicKey.createWithSeed(base, "anchor:idl", programId);
}

/**
 * Anyone can send lamports to an address before its program creates the account there, which
 * leaves it System owned and empty. Such an account counts as absent.
 */
function isUnclaimed(account: AccountInfo<Buffer> | null): boolean {
  return (
    account === null ||
    (account.owner.equals(SystemProgram.programId) && account.data.length === 0)
  );
}

/** The IDL in a Program Metadata account, or null when the program has no such account. */
export async function fetchMetadataIdl(
  connection: Connection,
  programId: PublicKey
): Promise<unknown> {
  return (await readMetadataIdl(connection, programId))?.idl ?? null;
}

async function readMetadataIdl(
  connection: Connection,
  programId: PublicKey
): Promise<{ idl: unknown; idlAccount: IdlAccount } | null> {
  const address = idlMetadataAddress(programId);
  const account = await connection.getAccountInfo(address, "finalized");
  if (isUnclaimed(account)) return null;
  const { data, owner } = account!;
  const fail = (reason: string) =>
    new Error(`IDL metadata account ${address.toBase58()} ${reason}`);
  if (!owner.equals(PROGRAM_METADATA_ID)) {
    throw fail("is not owned by the Program Metadata program");
  }
  if (
    data.length < METADATA_HEADER_LENGTH ||
    data[0] !== 2 ||
    !programId.toBuffer().equals(data.subarray(1, 33))
  ) {
    throw fail("does not hold metadata of this program");
  }
  // Header bytes 83 to 86: encoding, compression, format, data source. 87 to 90: data length.
  // The format is not checked, since writers may leave it unset.
  const [encoding, compression, , source] = data.subarray(83, 87);
  if (encoding !== 1 || source !== 0 || compression! > 2) {
    throw fail("does not store the IDL as text in the account");
  }
  const end = METADATA_HEADER_LENGTH + data.readUInt32LE(87);
  if (end > data.length) throw fail("is truncated");
  const packed = data.subarray(METADATA_HEADER_LENGTH, end);
  const unpack = [(raw: Buffer) => raw, gunzipSync, inflateSync][compression!]!;
  // Header bytes 33 to 64: the authority, all zero when none is set. 65: whether it can change.
  return {
    idl: JSON.parse(unpack(packed).toString("utf-8")),
    idlAccount: {
      address,
      kind: "program-metadata",
      authority: optionalKey(data.subarray(33, 65)),
      frozen: data[65] === 0,
    },
  };
}

const optionalKey = (bytes: Buffer): PublicKey | null =>
  bytes.equals(Buffer.alloc(32)) ? null : new PublicKey(bytes);

async function fetchOnchainIdl(
  connection: Connection,
  programId: PublicKey,
  programName: SolanaProgramName
): Promise<{ idl: unknown; idlAccount: IdlAccount }> {
  // The metadata account wins: the older `anchor:idl` account stays behind, frozen, after an upgrade.
  const fromMetadata = await readMetadataIdl(connection, programId);
  if (fromMetadata) return fromMetadata;
  // One read, so the IDL and its authority come from the same state.
  const address = await legacyIdlAddress(programId);
  const account = await connection.getAccountInfo(address, "finalized");
  if (!account) {
    throw new Error(
      `${
        PROGRAM_LABELS[programName]
      } on-chain IDL is not available for ${programId.toBase58()}`
    );
  }
  // Bytes 0 to 7: discriminator. 8 to 39: the authority, all zero once erased. 40 to 43: the
  // length of the zlib data that follows.
  const { data } = account;
  const packed = data.subarray(44, 44 + data.readUInt32LE(40));
  const authority = optionalKey(data.subarray(8, 40));
  return {
    idl: JSON.parse(inflateSync(packed).toString("utf-8")),
    idlAccount: {
      address,
      kind: "anchor-idl",
      authority,
      frozen: authority === null,
    },
  };
}

/** Who can rewrite the on-chain IDL, for operators to compare with the expected key. */
export function formatIdlAuthority({
  address,
  kind,
  authority,
  frozen,
}: IdlAccount): string {
  const writer = frozen
    ? "nobody, frozen"
    : kind === "program-metadata"
    ? `upgrade authority${authority ? ` and ${authority.toBase58()}` : " only"}`
    : authority!.toBase58();
  return `${writer} (${kind} account ${address.toBase58()})`;
}

export function getProtocolConfigAddress(programId: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("protocol_config")],
    programId
  );
  return pda;
}

export async function loadVerifiedProgramInfo(args: {
  connection: Connection;
  rpcUrl: string;
  repoRoot: string;
  programName: SolanaProgramName;
}): Promise<VerifiedProgramInfo> {
  const { connection, rpcUrl, repoRoot, programName } = args;
  const cluster = await resolveAnchorCluster(connection, rpcUrl);
  const ids = readAnchorTomlProgramIds(repoRoot, cluster);
  const configuredProgramId = ids[programName];

  if (!configuredProgramId) {
    throw new Error(
      `Missing ${programName} in Anchor.toml [programs.${cluster}]`
    );
  }

  const programId = new PublicKey(configuredProgramId);
  const idl = readIdl(repoRoot, programName);
  const configuredIdlAddress = idlAddress(
    idl,
    `${PROGRAM_LABELS[programName]} local`
  );
  if (configuredIdlAddress !== programId.toBase58()) {
    throw new Error(
      `${
        PROGRAM_LABELS[programName]
      } ID mismatch: Anchor.toml [programs.${cluster}] has ${programId.toBase58()}, but target IDL has ${configuredIdlAddress}`
    );
  }

  const localIdlName = idlName(idl);
  if (localIdlName && localIdlName !== programName) {
    throw new Error(
      `${PROGRAM_LABELS[programName]} local IDL name mismatch: expected ${programName}, got ${localIdlName}`
    );
  }

  const account = await connection.getAccountInfo(programId, "finalized");
  if (!account) {
    throw new Error(
      `${
        PROGRAM_LABELS[programName]
      } program ${programId.toBase58()} from Anchor.toml [programs.${cluster}] is not deployed on ${rpcUrl}`
    );
  }
  if (!account.executable) {
    throw new Error(
      `${
        PROGRAM_LABELS[programName]
      } program ${programId.toBase58()} from Anchor.toml [programs.${cluster}] exists on ${rpcUrl} but is not executable`
    );
  }

  const { idl: onchainIdl, idlAccount } = await fetchOnchainIdl(
    connection,
    programId,
    programName
  );
  const onchainIdlAddress = idlAddress(
    onchainIdl,
    `${PROGRAM_LABELS[programName]} on-chain`
  );
  if (onchainIdlAddress !== programId.toBase58()) {
    throw new Error(
      `${
        PROGRAM_LABELS[programName]
      } on-chain IDL address ${onchainIdlAddress} does not match Anchor.toml [programs.${cluster}] ${programId.toBase58()}`
    );
  }

  const onchainIdlName = idlName(onchainIdl);
  if (onchainIdlName && onchainIdlName !== programName) {
    throw new Error(
      `${PROGRAM_LABELS[programName]} on-chain IDL name mismatch: expected ${programName}, got ${onchainIdlName}`
    );
  }

  return {
    cluster,
    label: PROGRAM_LABELS[programName],
    programId,
    protocolConfig: getProtocolConfigAddress(programId),
    idl,
    onchainIdl,
    idlAccount,
  };
}

/**
 * Whether the program has created its `accountName` account at this PDA. Anyone can send lamports to
 * a PDA first, which leaves it System owned and empty, and the program can still create it.
 */
export async function isPdaInitialized(
  connection: Connection,
  pda: PublicKey,
  programId: PublicKey,
  accountName: "ProtocolConfig" | "MintFeeConfig"
): Promise<boolean> {
  const fetched = await connection.getAccountInfo(pda);
  if (isUnclaimed(fetched)) return false;
  const account = fetched!;
  const discriminator = createHash("sha256")
    .update(`account:${accountName}`)
    .digest()
    .subarray(0, 8);
  if (
    !account.owner.equals(programId) ||
    !account.data.subarray(0, 8).equals(discriminator)
  ) {
    throw new Error(
      `${pda.toBase58()} is not a ${accountName} of program ${programId.toBase58()}: ` +
        `owner ${account.owner.toBase58()}, ${account.data.length} bytes`
    );
  }
  return true;
}

export async function fetchProtocolConfig(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  program: any,
  protocolConfig: PublicKey,
  label: string,
  commitment: "confirmed" | "finalized" = "finalized"
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  try {
    return await program.account.protocolConfig.fetch(
      protocolConfig,
      commitment
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Unable to read live ${label} ProtocolConfig ${protocolConfig.toBase58()}. Aborting before mutation. ${message}`
    );
  }
}

// Same value as DEFAULT_ADMIN_TRANSFER_WINDOW_SECONDS in both programs.
const ADMIN_TRANSFER_WINDOW_SECONDS = 7 * 24 * 60 * 60;

/** What a rotation must do next: nominate `newAdmin`, wait out the delay, or accept. */
export function nextAdminTransferStep(
  config: {
    pendingDefaultAdmin: PublicKey | null;
    pendingDefaultAdminAcceptAfterTs: anchor.BN | null;
  },
  newAdmin: PublicKey,
  nowSeconds = Math.floor(Date.now() / 1000)
): "begin" | "wait" | "accept" {
  const acceptAfter = config.pendingDefaultAdminAcceptAfterTs?.toNumber();
  if (
    acceptAfter === undefined ||
    !config.pendingDefaultAdmin?.equals(newAdmin) ||
    nowSeconds > acceptAfter + ADMIN_TRANSFER_WINDOW_SECONDS
  ) {
    return "begin";
  }
  return nowSeconds < acceptAfter ? "wait" : "accept";
}

/** Tells the operator when to rerun a rotation that has to wait out the admin transfer delay. */
export function printAdminTransferWait(acceptAfterSeconds: number): void {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  console.log("Not finished: default_admin has not moved yet.");
  console.log(
    `Run this command again after ${iso(acceptAfterSeconds)} and before ${iso(
      acceptAfterSeconds + ADMIN_TRANSFER_WINDOW_SECONDS
    )}.`
  );
}

export function formatNullablePubkey(value: unknown): string {
  if (value === null || value === undefined) return "none";
  if (value instanceof PublicKey) return value.toBase58();
  if (
    typeof value === "object" &&
    "toBase58" in value &&
    typeof value.toBase58 === "function"
  ) {
    return value.toBase58();
  }
  return String(value);
}
