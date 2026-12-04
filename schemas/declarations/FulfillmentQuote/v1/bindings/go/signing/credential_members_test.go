package ldverification

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// TestConformance_CredentialMemberRefusals: Go gives every row of the
// committed table its verdict and reason; the TS suite asserts the same table.
func TestConformance_CredentialMemberRefusals(t *testing.T) {
	var table struct {
		Rows []struct {
			Name  string `json:"name"`
			Edits []struct {
				Path  []string `json:"path"`
				Value any      `json:"value"`
			} `json:"edits"`
			Refused *string `json:"refused"`
		} `json:"rows"`
	}
	if err := json.Unmarshal(readFixture(t, "credential-member-refusals.json"), &table); err != nil {
		t.Fatalf("parse the refusal table: %v", err)
	}
	if len(table.Rows) == 0 {
		t.Fatal("the refusal table has no rows")
	}
	contexts := partnerContexts(t, conformancePartnerContextURL, "partner-credentials-v1-context.jsonld")
	for _, row := range table.Rows {
		t.Run(row.Name, func(t *testing.T) {
			var vc map[string]any
			if err := json.Unmarshal(readFixture(t, "secp256k1-ts-vc-proof-partner.json"), &vc); err != nil {
				t.Fatalf("parse the credential: %v", err)
			}
			for _, edit := range row.Edits {
				node := vc
				for _, key := range edit.Path[:len(edit.Path)-1] {
					node = node[key].(map[string]any)
				}
				node[edit.Path[len(edit.Path)-1]] = edit.Value
			}
			raw, err := json.Marshal(vc)
			if err != nil {
				t.Fatal(err)
			}
			err = CheckCredentialMembersSigned(raw, contexts)
			if row.Refused == nil {
				if err != nil {
					t.Fatalf("refused: %v", err)
				}
				return
			}
			if !errors.Is(err, ErrCredentialMemberUnsigned) || !strings.Contains(err.Error(), *row.Refused+",") {
				t.Fatalf("err = %v, want ErrCredentialMemberUnsigned: %s", err, *row.Refused)
			}
		})
	}
}

func TestCheckCredentialMembersSigned_WithoutSuppliedContextsPasses(t *testing.T) {
	raw := []byte(`{"@context":["https://www.w3.org/2018/credentials/v1","https://partner.example/credentials/v1"],"note":null}`)
	if err := CheckCredentialMembersSigned(raw, nil); err != nil {
		t.Fatalf("nil contexts: %v", err)
	}
}

func TestCheckCredentialMembersSigned_RefusesAnythingButAnObject(t *testing.T) {
	contexts := partnerContexts(t, conformancePartnerContextURL, "partner-credentials-v1-context.jsonld")
	for _, raw := range []string{`[]`, `"vc"`, `null`, `{`} {
		if err := CheckCredentialMembersSigned([]byte(raw), contexts); err == nil {
			t.Errorf("%s: accepted", raw)
		}
	}
}
