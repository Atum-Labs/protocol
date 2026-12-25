package awardhash

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The awards payment-gateway-client builds, frozen in PaymentRequest/v1/conformance. A depositor
// route award carries the originator's presentation, whose challenge this package must compute
// from the same wire strings.
const awardSDKVectorsRelPath = "../../../../../PaymentRequest/v1/conformance/award-sdk-vectors.json"

type awardSDKVector struct {
	Name      string `json:"name"`
	Route     string `json:"route"`
	PaymentID string `json:"paymentId"`
	Quote     struct {
		QuoteID          string `json:"quote_id"`
		FulfillmentQuote struct {
			SettlerAddress string `json:"settler_address"`
		} `json:"fulfillment_quote"`
	} `json:"quote"`
	Award struct {
		Presentation *struct {
			Proof struct {
				Challenge string `json:"challenge"`
			} `json:"proof"`
		} `json:"presentation"`
	} `json:"award"`
}

func TestAwardSDKVectors_PresentationChallengeIsTheAwardHash(t *testing.T) {
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatalf("cwd: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(cwd, awardSDKVectorsRelPath))
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var file struct {
		Vectors []awardSDKVector `json:"vectors"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}

	presented := 0
	for _, v := range file.Vectors {
		t.Run(v.Name, func(t *testing.T) {
			if v.Award.Presentation == nil {
				if v.Route == "depositor" {
					t.Fatalf("depositor-route award carries no presentation")
				}
				return
			}
			presented++
			want, err := ComputeAwardHash(v.PaymentID, v.Quote.QuoteID, v.Quote.FulfillmentQuote.SettlerAddress)
			if err != nil {
				t.Fatalf("ComputeAwardHash: %v", err)
			}
			if got := v.Award.Presentation.Proof.Challenge; got != want {
				t.Fatalf("presentation challenge = %s, want the award hash %s", got, want)
			}
		})
	}
	if presented == 0 {
		t.Fatalf("no vector carries a presentation")
	}
}
