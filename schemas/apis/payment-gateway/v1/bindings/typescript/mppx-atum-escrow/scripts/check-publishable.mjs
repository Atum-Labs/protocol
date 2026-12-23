// Thin shim over the shared guard (@atum-labs/publish-guard). The invariants and
// their tests live in tooling/publish-guard; this package's inputs live in
// ../publish-guard.config.mjs.
//
// The file stays at this path because CI invokes it directly
// (`node schemas/apis/payment-gateway/v1/bindings/typescript/mppx-atum-escrow/scripts/check-publishable.mjs`).
import { fileURLToPath, URL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkPublishable, loadConfig } from '@atum-labs/publish-guard';

let flags;
try {
  ({ values: flags } = parseArgs({ options: { 'skip-consumer': { type: 'boolean' } } }));
} catch (e) {
  console.error(`${e.message}\nusage: node scripts/check-publishable.mjs [--skip-consumer]`);
  process.exit(2);
}

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const cfg = await loadConfig(pkgRoot);
const ok = checkPublishable({
  pkgRoot,
  consumer: cfg.consumer,
  requiredFiles: cfg.requiredFiles,
  skipConsumer: flags['skip-consumer'],
});
process.exit(ok ? 0 : 1);
