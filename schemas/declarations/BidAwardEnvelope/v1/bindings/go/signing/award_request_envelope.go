package awardhash

import (
	_ "embed"
	"encoding/json"
	"fmt"
)

// AwardRequestEnvelopeContextURL is the declaration @context IRI of an originator's award
// presentation, the AwardRequestEnvelope.
const AwardRequestEnvelopeContextURL = "https://schemas.atum.network/declarations/AwardRequestEnvelope/v1/context.jsonld"

// AwardRequestEnvelopeType is the declaration type an AwardRequestEnvelope binds into its signed
// `type` array. A verifier passes it as the expected declaration type.
const AwardRequestEnvelopeType = "AwardRequestEnvelope"

// A snapshot of the declaration's context.jsonld, which go:embed cannot reach from here. A test
// compares the two byte for byte.
//
//go:embed contexts/award-request-envelope-context.jsonld
var awardRequestEnvelopeContext []byte

// AwardRequestEnvelopeContext returns the AwardRequestEnvelope @context, parsed, for a verifier's
// per-call envelope contexts under AwardRequestEnvelopeContextURL. Each call parses a fresh copy,
// so a caller that changes the returned value never changes what a later signature covers.
func AwardRequestEnvelopeContext() (any, error) {
	var ctx any
	if err := json.Unmarshal(awardRequestEnvelopeContext, &ctx); err != nil {
		return nil, fmt.Errorf("awardhash: embedded AwardRequestEnvelope context is corrupt: %w", err)
	}
	return ctx, nil
}
