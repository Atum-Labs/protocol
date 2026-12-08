package ldverification

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

const (
	awardRequestEnvelopeContextURL = "https://schemas.atum.network/declarations/AwardRequestEnvelope/v1/context.jsonld"
	bidAwardEnvelopeContextURL     = "https://schemas.atum.network/declarations/BidAwardEnvelope/v1/context.jsonld"
)

func declarationContext(t *testing.T, declaration string) map[string]any {
	t.Helper()
	path := filepath.Join(conformanceFixturesDir(t), "..", "..", "..", "..", declaration, "v1", "context.jsonld")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s context: %v", declaration, err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("parse %s context: %v", declaration, err)
	}
	return parsed
}

// The originator presentations payment-gateway-client signs into its award vectors verify as
// AwardRequestEnvelope, and never as the award authority's BidAwardEnvelope.
func TestConformance_SDKAwardPresentationsAreAwardRequestEnvelopes(t *testing.T) {
	path := filepath.Join(conformanceFixturesDir(t), "..", "..", "..", "..", "PaymentRequest", "v1", "conformance", "award-sdk-vectors.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var file struct {
		Vectors []struct {
			Name  string `json:"name"`
			Award struct {
				Presentation json.RawMessage `json:"presentation"`
			} `json:"award"`
		} `json:"vectors"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	contexts := map[string]any{
		awardRequestEnvelopeContextURL: declarationContext(t, "AwardRequestEnvelope"),
		bidAwardEnvelopeContextURL:     declarationContext(t, "BidAwardEnvelope"),
	}

	presented := 0
	for _, v := range file.Vectors {
		if len(v.Award.Presentation) == 0 {
			continue
		}
		presented++
		t.Run(v.Name, func(t *testing.T) {
			var p struct {
				Holder string `json:"holder"`
				Proof  struct {
					Created   string `json:"created"`
					Challenge string `json:"challenge"`
					Domain    string `json:"domain"`
				} `json:"proof"`
			}
			if err := json.Unmarshal(v.Award.Presentation, &p); err != nil {
				t.Fatalf("parse presentation: %v", err)
			}
			now, err := time.Parse(time.RFC3339, p.Proof.Created)
			if err != nil {
				t.Fatalf("parse created: %v", err)
			}
			opts := func(declarationType string) VerifyVPOptions {
				return VerifyVPOptions{
					ExpectedChallenge:       p.Proof.Challenge,
					ExpectedDomain:          p.Proof.Domain,
					ExpectedHolder:          p.Holder,
					ExpectedDeclarationType: declarationType,
					Now:                     now,
					MaxProofAge:             time.Minute,
					MaxFutureSkew:           time.Minute,
					ExtraEnvelopeContexts:   contexts,
				}
			}

			if _, err := VerifyVP(v.Award.Presentation, opts("AwardRequestEnvelope")); err != nil {
				t.Fatalf("VerifyVP as AwardRequestEnvelope: %v", err)
			}
			if _, err := VerifyVP(v.Award.Presentation, opts("BidAwardEnvelope")); !errors.Is(err, ErrVPDeclarationTypeMismatch) {
				t.Fatalf("VerifyVP as BidAwardEnvelope = %v, want ErrVPDeclarationTypeMismatch", err)
			}

			var doc map[string]any
			if err := json.Unmarshal(v.Award.Presentation, &doc); err != nil {
				t.Fatalf("parse presentation: %v", err)
			}
			remarshaled, err := json.Marshal(doc)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			if _, err := VerifyVP(remarshaled, opts("AwardRequestEnvelope")); err != nil {
				t.Fatalf("VerifyVP re-marshaled as AwardRequestEnvelope: %v", err)
			}
			doc["type"] = append(doc["type"].([]any), "BidAwardEnvelope")
			relabeled, err := json.Marshal(doc)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			if _, err := VerifyVP(relabeled, opts("BidAwardEnvelope")); err == nil {
				t.Fatalf("VerifyVP with BidAwardEnvelope appended to type verified")
			}
		})
	}
	if presented == 0 {
		t.Fatalf("no vector carries a presentation")
	}
}
