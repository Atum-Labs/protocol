package awardhash

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

const awardRequestEnvelopeDir = "../../../../../AwardRequestEnvelope/v1/"

func TestAwardRequestEnvelopeContext_MatchesTheDeclaration(t *testing.T) {
	canonical, err := os.ReadFile(awardRequestEnvelopeDir + "context.jsonld")
	if err != nil {
		t.Fatalf("read canonical context: %v", err)
	}
	if !bytes.Equal(awardRequestEnvelopeContext, canonical) {
		t.Fatalf("contexts/award-request-envelope-context.jsonld differs from %scontext.jsonld; copy it again", awardRequestEnvelopeDir)
	}

	raw, err := os.ReadFile(awardRequestEnvelopeDir + "schema.json")
	if err != nil {
		t.Fatalf("read schema: %v", err)
	}
	var schema struct {
		ID string `json:"$id"`
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatalf("parse schema: %v", err)
	}
	if want := strings.Replace(AwardRequestEnvelopeContextURL, "context.jsonld", "schema.json", 1); schema.ID != want {
		t.Fatalf("schema $id = %q, want %q", schema.ID, want)
	}

	ctx, err := AwardRequestEnvelopeContext()
	if err != nil {
		t.Fatalf("AwardRequestEnvelopeContext: %v", err)
	}
	term := ctx.(map[string]any)["@context"].(map[string]any)[AwardRequestEnvelopeType]
	want := map[string]any{"@id": "atum:" + AwardRequestEnvelopeType, "@type": "@id"}
	if got, _ := json.Marshal(term); string(got) != string(mustMarshal(t, want)) {
		t.Fatalf("context term %s = %s, want %s", AwardRequestEnvelopeType, got, mustMarshal(t, want))
	}
}

func TestAwardRequestEnvelopeContext_ParsesAFreshCopyEachCall(t *testing.T) {
	first, err := AwardRequestEnvelopeContext()
	if err != nil {
		t.Fatalf("AwardRequestEnvelopeContext: %v", err)
	}
	delete(first.(map[string]any)["@context"].(map[string]any), AwardRequestEnvelopeType)

	second, err := AwardRequestEnvelopeContext()
	if err != nil {
		t.Fatalf("AwardRequestEnvelopeContext: %v", err)
	}
	if _, ok := second.(map[string]any)["@context"].(map[string]any)[AwardRequestEnvelopeType]; !ok {
		t.Fatal("a change to one returned context reached the next call")
	}
}

func mustMarshal(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return b
}
