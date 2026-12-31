import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { Connection, PublicKey } from "@solana/web3.js";

// What configure-token signs with and reads. The names come from the program source.
const CHECKED = [
  ["instructions", "allow_mint"],
  ["instructions", "set_mint_fee_config"],
  ["instructions", "pin_mint_permanent_delegate"],
  ["accounts", "MintFeeConfig"],
  ["types", "MintFeeConfig"],
  ["accounts", "ProtocolConfig"],
  ["types", "ProtocolConfig"],
] as const;

type Version = "v4" | "v5";

/** v4 is the escrow `deployments-v4.json` records for the cluster, any other program is v5. */
export async function escrowVersion(
  connection: Connection,
  svmRoot: string,
  programId: PublicKey
): Promise<Version> {
  const deployments = JSON.parse(
    fs.readFileSync(path.join(svmRoot, "deployments-v4.json"), "utf-8")
  ) as Record<string, { contracts: { Escrow: string } }>;
  // Keyed by the CAIP-2 reference, the first 32 characters of the genesis hash.
  const chain = (await connection.getGenesisHash()).slice(0, 32);
  return deployments[chain]?.contracts.Escrow === programId.toBase58()
    ? "v4"
    : "v5";
}

export function readRepoEscrowIdl(svmRoot: string, version: Version): unknown {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        svmRoot,
        "bindings/typescript/escrow-encoding/idl-history",
        version,
        "escrow.json"
      ),
      "utf-8"
    )
  );
}

// Every entry with the name, so a second one cannot hide behind a matching one. Docs are left out.
function definitions(idl: unknown, section: string, name: string): unknown {
  const entries = (idl as Record<string, unknown>)[section];
  if (!Array.isArray(entries)) return [];
  return JSON.parse(
    JSON.stringify(
      entries.filter((entry) => entry?.name === name),
      (key, value) => (key === "docs" ? undefined : value)
    )
  );
}

/** Throws, naming each definition that differs, unless the on-chain IDL matches the repo copy. */
export function assertEscrowIdlMatchesRepo(
  onchainIdl: unknown,
  repoIdl: unknown,
  version: Version
): void {
  const differing = CHECKED.filter(
    ([section, name]) =>
      !isDeepStrictEqual(
        definitions(onchainIdl, section, name),
        definitions(repoIdl, section, name)
      )
  ).map(([section, name]) => `${name} (${section})`);
  if (differing.length > 0) {
    throw new Error(
      `On-chain escrow IDL differs from idl-history/${version}/escrow.json in: ${differing.join(
        ", "
      )}. Nothing was signed. Check who holds the IDL account authority.`
    );
  }
}

/**
 * The repo IDL of the deployed escrow version, addressed to the program, once the on-chain IDL
 * matches it in every checked definition. Scripts build their calls and decoders from it.
 */
export async function verifiedRepoEscrowIdl(
  connection: Connection,
  svmRoot: string,
  escrow: { programId: PublicKey; onchainIdl: unknown }
): Promise<{ version: Version; idl: Record<string, unknown> }> {
  const version = await escrowVersion(connection, svmRoot, escrow.programId);
  const repoIdl = readRepoEscrowIdl(svmRoot, version);
  assertEscrowIdlMatchesRepo(escrow.onchainIdl, repoIdl, version);
  return {
    version,
    idl: {
      ...(repoIdl as Record<string, unknown>),
      address: escrow.programId.toBase58(),
    },
  };
}
