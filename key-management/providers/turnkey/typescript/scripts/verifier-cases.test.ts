import * as fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { TurnkeyClient } from '../src/client';
import { verifierCases } from './verifier-cases';

const SOL = '9jJDiD25RUicWu4uVAmVtETvHVp5ooq3ntB7c1D9TqNP';

describe('verifierCases', () => {
  it('signs the frozen solana/delivered verdict preimage as the Solana positive control', async () => {
    const vectors = JSON.parse(
      fs.readFileSync(
        new URL(
          '../../../../../schemas/apis/veri-fill/v1/conformance/verdict-preimage-vectors.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { accept: { name: string; preimageHex: string; byteLength: number }[] };
    const want = vectors.accept.find((v) => v.name === 'solana/delivered')!;

    const sent: Array<Record<string, unknown>> = [];
    const client = {
      signRawPayload: async (input: Record<string, unknown>) => {
        sent.push(input);
        return {};
      },
    } as unknown as TurnkeyClient;
    const verdict = verifierCases({ chains: {}, client: () => client, solanaAddress: SOL }).find(
      (c) => c.name.includes('verdict preimage'),
    )!;

    expect(verdict.expect).toBe('ALLOW');
    expect(verdict.name).toContain(`${want.byteLength}-byte`);
    await verdict.run();
    expect(sent).toEqual([
      {
        signWith: SOL,
        payload: want.preimageHex,
        encoding: 'PAYLOAD_ENCODING_HEXADECIMAL',
        hashFunction: 'HASH_FUNCTION_NOT_APPLICABLE',
      },
    ]);
  });
});
