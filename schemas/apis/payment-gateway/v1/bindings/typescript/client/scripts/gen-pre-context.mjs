#!/usr/bin/env node
// Inlines the envelope JSON-LD @contexts this client signs under: the PaymentRequestEnvelope
// context into src/pre-context.generated.ts and the AwardRequestEnvelope context into
// src/award-envelope-context.generated.ts.
//
// The signer must be handed these contexts: they are deliberately NOT registered on the
// FulfillmentQuote signer's global loader (that would cross a layering boundary), so every
// producer and verifier supplies them per call.
//
// Inlined rather than read from disk for the reason the signing libraries were: a path
// relative to this module resolves against a CONSUMER's output once re-bundled, and this
// package is itself bundled into an ESM package. Nothing here touches the filesystem or the
// network.
//
// Pass --check to verify instead of write.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const scriptDir = dirname(fileURLToPath(import.meta.url));
// This package sits at schemas/apis/payment-gateway/v1/bindings/typescript/client,
// so the repository root is seven levels above the package directory.
const REPO_ROOT = resolve(scriptDir, '..', '../../../../../../..');
// The canonical home of the two PRE constants bound into every envelope signature. Reading them
// here rather than retyping them in envelope-signing.ts means one source of truth: the Go binding
// reads the same file's siblings, so if the URL ever moves, both halves move together instead of
// this client quietly signing under the old terms.
const VERSION_TS = resolve(
  REPO_ROOT,
  'schemas/declarations/PaymentRequestEnvelope/v1/bindings/typescript/version.ts',
);

/** Pull an `export const NAME = "value"` out of the canonical version module. */
function canonicalConstant(name) {
  const source = readFileSync(VERSION_TS, 'utf-8');
  const m = source.match(new RegExp(`export const ${name}\\s*=\\s*\n?\\s*"([^"]+)"`));
  if (!m) {
    throw new Error(`gen-pre-context: ${name} not found in ${VERSION_TS}`);
  }
  return m[1];
}

function header(source) {
  return [
    '// GENERATED FILE — DO NOT EDIT.',
    '//',
    '// Written by scripts/gen-pre-context.mjs from',
    `// ${source}. Run \`pnpm run prebuild\``,
    '// to regenerate; `pnpm run check:pre-context` fails if it has drifted.',
    '',
    '// Deep-frozen at module load. This object is shared by every call, so a caller (or a',
    '// library reaching into it) that mutated it would change what this package SIGNS for the',
    '// rest of the process — silently, because the document still looks right and only the',
    '// signature differs. Freezing makes that mutation fail instead of succeeding quietly.',
    '//',
    '// Consumers that need a mutable copy get one from structuredClone at the point of use;',
    '// the JSON-LD processor is handed a clone for exactly that reason.',
    'function deepFreeze<T>(value: T): T {',
    "  if (value && typeof value === 'object') {",
    '    for (const key of Object.getOwnPropertyNames(value)) {',
    '      deepFreeze((value as Record<string, unknown>)[key]);',
    '    }',
    '    Object.freeze(value);',
    '  }',
    '  return value;',
    '}',
    '',
  ];
}

function frozenContext(name, source) {
  const parsed = JSON.parse(readFileSync(resolve(REPO_ROOT, source), 'utf-8'));
  return [
    `export const ${name}: Record<string, unknown> = deepFreeze(`,
    `  ${JSON.stringify(parsed, null, 2).replace(/\n/g, '\n  ')},`,
    ');',
  ];
}

const PRE_SRC = 'schemas/declarations/PaymentRequestEnvelope/v1/context.jsonld';
const AWARD_SRC = 'schemas/declarations/AwardRequestEnvelope/v1/context.jsonld';

const OUTPUTS = [
  {
    out: resolve(scriptDir, '../src/pre-context.generated.ts'),
    render: () =>
      [
        ...header(PRE_SRC),
        ...frozenContext('PAYMENT_REQUEST_ENVELOPE_CONTEXT', PRE_SRC),
        '',
        '// Copied from the canonical version module, NOT retyped. Both are bound into the holder',
        '// signature, so a client carrying a stale copy would keep signing under terms the verifier',
        '// has already moved on from -- and nothing would fail loudly.',
        `export const PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL = ${JSON.stringify(canonicalConstant('CONTEXT_URL'))};`,
        `export const PAYMENT_REQUEST_ENVELOPE_TYPE = ${JSON.stringify(canonicalConstant('ENVELOPE_TYPE'))};`,
        '',
      ].join('\n'),
  },
  {
    // Its URL and type come from the award-hash binding, which pins them to this file.
    out: resolve(scriptDir, '../src/award-envelope-context.generated.ts'),
    render: () =>
      [
        ...header(AWARD_SRC),
        ...frozenContext('AWARD_REQUEST_ENVELOPE_CONTEXT', AWARD_SRC),
        '',
      ].join('\n'),
  },
];

if (process.argv.includes('--check')) {
  for (const { out, render } of OUTPUTS) {
    const problem = !existsSync(out)
      ? 'missing'
      : readFileSync(out, 'utf-8') !== render()
        ? 'stale'
        : '';
    if (problem) {
      process.stderr.write(
        `generated envelope context ${out} is ${problem}; run 'pnpm run prebuild' in payment-gateway-client\n`,
      );
      process.exit(1);
    }
  }
  process.exit(0);
}

for (const { out, render } of OUTPUTS) writeFileSync(out, render());
process.stdout.write('✅ inlined the PaymentRequestEnvelope and AwardRequestEnvelope contexts\n');
