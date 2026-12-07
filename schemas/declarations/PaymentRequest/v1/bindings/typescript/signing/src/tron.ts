// A secp256k1 key's account on Tron, and which did:pkh accounts name a recovered signer.

import bs58 from "bs58";
import { getBytes, sha256 } from "ethers";

// tronAddressOf is the Tron account a secp256k1 key's EVM address names: 0x41 followed by the
// same 20 bytes, in base58check. EVM and Tron derive the address from the same public-key hash,
// so this only changes how it is written. Mirror of evmHashToTronBase58 in recover_signer.go.
export function tronAddressOf(evmAddress: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(evmAddress)) {
    throw new Error(`tronAddressOf: ${JSON.stringify(evmAddress)} is not a 0x address`);
  }
  const payload = getBytes("0x41" + evmAddress.slice(2));
  const checksum = getBytes(sha256(sha256(payload))).subarray(0, 4);
  const out = new Uint8Array(25);
  out.set(payload, 0);
  out.set(checksum, 21);
  return bs58.encode(out);
}

// verificationMethodNamesSecp256k1Signer reports whether a did:pkh verificationMethod names the
// account `address` derives to: the hex address in any case on eip155, its base58check spelling
// exactly on tron. Any other method, or a malformed one, names no secp256k1 signer. Mirror of the
// function of the same name in verify.go.
export function verificationMethodNamesSecp256k1Signer(method: string, address: string): boolean {
  const hash = method.indexOf("#");
  const did = hash === -1 ? method : method.slice(0, hash);
  const prefix = "did:pkh:";
  if (did.length < prefix.length || did.slice(0, prefix.length).toLowerCase() !== prefix) {
    return false;
  }
  const afterPrefix = did.slice(prefix.length);
  const cut = afterPrefix.indexOf(":");
  if (cut === -1) return false;
  const namespace = afterPrefix.slice(0, cut).toLowerCase();
  const rest = afterPrefix.slice(cut + 1);
  const idx = rest.lastIndexOf(":");
  if (idx <= 0 || idx === rest.length - 1) return false;
  const account = rest.slice(idx + 1);
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
  switch (namespace) {
    case "eip155":
      return account.toLowerCase() === address.toLowerCase();
    case "tron":
      return account === tronAddressOf(address);
    default:
      return false;
  }
}
