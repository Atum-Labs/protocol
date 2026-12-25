package ldverification

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The payment and quote requests payment-gateway-client signs for a Tron holder and a Solana
// holder, as conformance/client-holder-vectors.json freezes them (its holder-vectors.test.ts
// regenerates the file). Each must recover its holder's account on its source chain, the identity
// a gateway compares with the originator it is told of.

type clientHolderRequestVectors struct {
	Requests []struct {
		Name        string          `json:"name"`
		SourceChain string          `json:"source_chain"`
		Signer      string          `json:"signer"`
		Signed      json.RawMessage `json:"signed"`
	} `json:"requests"`
}

func readClientHolderRequestVectors(t *testing.T) clientHolderRequestVectors {
	t.Helper()
	path := filepath.Join("..", "..", "..", "conformance", "client-holder-vectors.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var v clientHolderRequestVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	if len(v.Requests) != 4 {
		t.Fatalf("want a payment and a quote request for each of tron and solana, got %d", len(v.Requests))
	}
	return v
}

func TestClientHolderVectors_RequestsRecoverTheirHolder(t *testing.T) {
	for _, r := range readClientHolderRequestVectors(t).Requests {
		t.Run(r.Name, func(t *testing.T) {
			got, err := RecoverSignerIdentity(r.Signed, r.SourceChain)
			if err != nil {
				t.Fatalf("RecoverSignerIdentity: %v", err)
			}
			if got != r.Signer {
				t.Fatalf("recovered %q, want %q", got, r.Signer)
			}
		})
	}
}

// The source chain decides how the signer is read: a Tron request read on an EVM chain is the hex
// address, not the holder's Tron account, and a Solana proof names its own network, so read on
// another network it is refused.
func TestClientHolderVectors_RequestsAreReadOnTheirSourceChain(t *testing.T) {
	for _, r := range readClientHolderRequestVectors(t).Requests {
		t.Run(r.Name, func(t *testing.T) {
			switch r.SourceChain {
			case "tron:shasta":
				got, err := RecoverSignerIdentity(r.Signed, "eip155:1")
				if err != nil {
					t.Fatalf("RecoverSignerIdentity on eip155: %v", err)
				}
				if got == r.Signer {
					t.Fatalf("read on eip155 as the Tron account %q", got)
				}
			default:
				if _, err := RecoverSignerIdentity(r.Signed, "solana:devnet"); err == nil {
					t.Fatal("a Solana proof read on another network was accepted")
				}
			}
		})
	}
}
