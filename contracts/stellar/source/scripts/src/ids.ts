/** Deterministic ids and ledger keys. Pure functions: no network, no keys. */
import { Address, StrKey, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';

export type ContractKind = 'escrow' | 'fulfillment-proxy';

const WASM_MAGIC = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

/** SHA-256 through the SDK's `hash`, the same primitive Stellar derives network and contract ids with. */
export function sha256(data: Uint8Array): Buffer {
  return Buffer.from(hash(Buffer.from(data)));
}

export function toHex(b: Uint8Array): string {
  return Buffer.from(b).toString('hex');
}

/** Reject anything that is not a wasm module before it costs a transaction fee. */
export function assertWasm(bytes: Uint8Array, label: string): void {
  if (bytes.length < WASM_MAGIC.length || !WASM_MAGIC.every((b, i) => bytes[i] === b)) {
    throw new Error(`${label}: not a WebAssembly module (bad magic bytes)`);
  }
}

/**
 * Salt for the deterministic contract id. Same deployer + kind + tag on the same network always
 * yields the same address, which is what makes a re-run find the existing instance instead of
 * deploying a second one. A new version of a contract is a new `--salt-tag`.
 */
export function deploySalt(kind: ContractKind, saltTag: string): Buffer {
  return sha256(Buffer.from(`atum/stellar/${kind}/${saltTag}`, 'utf8'));
}

/** contract id = sha256(HashIdPreimage::ContractId{network_id, FromAddress{deployer, salt}}) */
export function deriveContractId(
  networkPassphrase: string,
  deployer: string,
  salt: Uint8Array,
): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(networkPassphrase, 'utf8')),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(deployer).toScAddress(),
          salt: Buffer.from(salt),
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

export function contractCodeKey(wasmHash: Uint8Array): xdr.LedgerKey {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash) }));
}

export function contractInstanceKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/**
 * The ledger key of `holder`'s balance inside a Stellar Asset Contract: a persistent entry in the
 * token contract's own data, keyed by the `Balance(Address)` variant of the contract's data-key enum,
 * which is a two-element vec of the symbol `Balance` and the holder. The escrow's keep-alive does not
 * touch it. Only a Stellar Asset Contract is known to use this layout; a custom token has its own.
 */
export function tokenBalanceKey(token: string, holder: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(token).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), new Address(holder).toScVal()]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

export function stateArchivalConfigKey(): xdr.LedgerKey {
  return xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId: xdr.ConfigSettingId.configSettingStateArchival,
    }),
  );
}

/** A persistent entry in `contract`'s own data, keyed by the ScVal of its `DataKey` variant. */
function persistentDataKey(contract: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

function bytes32(hex: string, what: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`${what} must be 64 lowercase hex characters`);
  return Buffer.from(hex, 'hex');
}

/**
 * The escrow's live-deposit entry, `DataKey::ActiveDeposit(deposit_id)` in escrow/src/storage.rs: a
 * `#[contracttype]` tuple variant encodes as a vec of its name and its fields. The key is the same
 * whether the entry holds the deposit's hash or the deposit record (CORE-5931), so the keeper does not
 * depend on what the entry holds. The golden value in keeper.test.ts was produced by the contract's
 * own encoding.
 */
export function escrowDepositKey(escrow: string, depositIdHex: string): xdr.LedgerKey {
  return persistentDataKey(
    escrow,
    xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol('ActiveDeposit'),
      xdr.ScVal.scvBytes(bytes32(depositIdHex, 'deposit id')),
    ]),
  );
}

/** One `strict_fulfill` marker: the payment it is keyed on, not the bare quote hash. */
export interface MarkerRef {
  /** 64 lowercase hex characters */
  readonly quoteHash: string;
  /** G... or C... recipient */
  readonly to: string;
  /** C... token contract */
  readonly token: string;
  /** i128 as a decimal string, as it is too wide for a JSON number */
  readonly amount: string;
}

/**
 * The proxy's marker entry, `DataKey::StrictFulfilled(quote_hash, to, token, amount)` in
 * fulfillment_proxy/src/storage.rs. The golden value in keeper.test.ts was produced by the contract's
 * own encoding.
 */
export function proxyMarkerKey(proxy: string, m: MarkerRef): xdr.LedgerKey {
  if (!/^-?\d+$/.test(m.amount)) throw new Error('marker amount must be a decimal integer');
  return persistentDataKey(
    proxy,
    xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol('StrictFulfilled'),
      xdr.ScVal.scvBytes(bytes32(m.quoteHash, 'quote hash')),
      new Address(m.to).toScVal(),
      new Address(m.token).toScVal(),
      nativeToScVal(BigInt(m.amount), { type: 'i128' }),
    ]),
  );
}
