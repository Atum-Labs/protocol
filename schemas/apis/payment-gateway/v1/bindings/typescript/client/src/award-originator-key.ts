// The key awardQuote signs an originator's presentation through, over the award hash it computed.
// Not part of the public API: an originator's only public method is `check`. Registered with
// Symbol.for because the package root and /signing are separate bundles, each with its own copy of
// this module.

export const SIGN_AWARD_PRESENTATION: unique symbol = Symbol.for(
  '@atumlabs/payment-gateway-client/sign-award-presentation',
);
