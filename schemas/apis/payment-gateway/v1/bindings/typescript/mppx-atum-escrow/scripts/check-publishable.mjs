// Thin shim over the shared guard (@atum-labs/publish-guard). The invariants and
// their tests live in tooling/publish-guard; this package's inputs live in
// ../publish-guard.config.mjs.
//
// The file stays at this path because CI invokes it directly
// (`node schemas/apis/payment-gateway/v1/bindings/typescript/mppx-atum-escrow/scripts/check-publishable.mjs`).
import { fileURLToPath, URL } from 'node:url';
import { runCheckShim } from '@atum-labs/publish-guard';

process.exit(await runCheckShim({ pkgRoot: fileURLToPath(new URL('..', import.meta.url)) }));
