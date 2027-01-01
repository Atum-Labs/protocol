package pgclient

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/crypto"
	"github.com/stretchr/testify/require"

	fqsigning "github.com/atum-labs/protocol/schemas/apis/payment-gateway/v1/bindings/go/client/internal/schemas/declarations/FulfillmentQuote/v1/bindings/go/signing"
)

const partnerContextURL = "https://partner.example/credentials/v1"

var (
	conformance     = filepath.Join("..", "..", "..", "..", "..", "..", "declarations")
	partnerFixtures = filepath.Join(conformance, "FulfillmentQuote", "v1", "conformance", "fixtures")
	sdkVectorsPath  = filepath.Join(conformance, "PaymentRequestEnvelope", "v1", "conformance", "partner-envelope-sdk-vectors.json")
)

// partnerEnvelopeVectors is PaymentRequestEnvelope/v1/conformance/partner-envelope-sdk-vectors.json:
// envelopes the TypeScript SDK built with a partner credential, and the verdict its
// verifyEnvelope gives each case, which VerifyEnvelope must give too.
type partnerEnvelopeVectors struct {
	Build struct {
		ChainID   string            `json:"chainId"`
		Account   string            `json:"account"`
		Challenge string            `json:"challenge"`
		Domain    string            `json:"domain"`
		Created   string            `json:"created"`
		HolderVCs []json.RawMessage `json:"holderVCs"`
	} `json:"build"`
	Envelopes map[string]json.RawMessage `json:"envelopes"`
	Cases     []struct {
		Name     string `json:"name"`
		Envelope string `json:"envelope"`
		Options  struct {
			Challenge          string `json:"challenge"`
			Domain             string `json:"domain"`
			Holder             string `json:"holder"`
			Now                string `json:"now"`
			MaxProofAgeMs      int64  `json:"maxProofAgeMs"`
			CredentialContexts bool   `json:"credentialContexts"`
		} `json:"options"`
		Accepted    bool `json:"accepted"`
		RefusedWith struct {
			Go string `json:"go"`
		} `json:"refusedWith"`
	} `json:"cases"`
}

func readJSON(t *testing.T, path string, into any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(raw, into))
}

func sdkVectors(t *testing.T) partnerEnvelopeVectors {
	t.Helper()
	var v partnerEnvelopeVectors
	readJSON(t, sdkVectorsPath, &v)
	return v
}

func partnerContexts(t *testing.T) map[string]any {
	t.Helper()
	var doc map[string]any
	readJSON(t, filepath.Join(partnerFixtures, "partner-credentials-v1-context.jsonld"), &doc)
	return map[string]any{partnerContextURL: doc}
}

func partnerCredential(t *testing.T) json.RawMessage {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(partnerFixtures, "secp256k1-go-vc-proof-partner.json"))
	require.NoError(t, err)
	return raw
}

func parseTime(t *testing.T, s string) time.Time {
	t.Helper()
	at, err := time.Parse(time.RFC3339, s)
	require.NoError(t, err)
	return at
}

// The envelope options the vectors were built with.
func vectorBuildOptions(t *testing.T, v partnerEnvelopeVectors) EnvelopeOptions {
	t.Helper()
	return EnvelopeOptions{
		HolderVCs:               v.Build.HolderVCs,
		Signer:                  testSigner(t),
		ChainID:                 v.Build.ChainID,
		HolderAddress:           v.Build.Account,
		Challenge:               v.Build.Challenge,
		Domain:                  v.Build.Domain,
		Now:                     parseTime(t, v.Build.Created),
		ExtraCredentialContexts: partnerContexts(t),
	}
}

func verifyOptionsAt(t *testing.T, v partnerEnvelopeVectors, now string) VerifyEnvelopeOptions {
	t.Helper()
	return VerifyEnvelopeOptions{
		Challenge:               v.Build.Challenge,
		Domain:                  v.Build.Domain,
		Holder:                  DIDForAccount(v.Build.ChainID, v.Build.Account),
		ExtraCredentialContexts: partnerContexts(t),
		Now:                     parseTime(t, now),
	}
}

// withoutJWS drops proof.jws, which the vectors pin by verification rather than by bytes.
func withoutJWS(t *testing.T, envelope []byte) map[string]any {
	t.Helper()
	var doc map[string]any
	require.NoError(t, json.Unmarshal(envelope, &doc))
	delete(doc["proof"].(map[string]any), "jws")
	return doc
}

func TestPartnerEnvelopeSDKVectors_BuildEnvelopeBuildsTheSameEnvelope(t *testing.T) {
	v := sdkVectors(t)
	built, err := BuildEnvelope(vectorBuildOptions(t, v))
	require.NoError(t, err)
	require.Equal(t, withoutJWS(t, v.Envelopes["partner"]), withoutJWS(t, built))

	res, err := VerifyEnvelope(built, verifyOptionsAt(t, v, v.Cases[0].Options.Now))
	require.NoError(t, err)
	require.Equal(t, DIDForAccount(v.Build.ChainID, v.Build.Account), res.Holder)
}

func TestPartnerEnvelopeSDKVectors_EveryCaseGetsItsVerdict(t *testing.T) {
	v := sdkVectors(t)
	require.NotEmpty(t, v.Cases)
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			envelope, ok := v.Envelopes[c.Envelope]
			require.True(t, ok, "no envelope %q", c.Envelope)
			opts := VerifyEnvelopeOptions{
				Challenge:   c.Options.Challenge,
				Domain:      c.Options.Domain,
				Holder:      c.Options.Holder,
				Now:         parseTime(t, c.Options.Now),
				MaxProofAge: time.Duration(c.Options.MaxProofAgeMs) * time.Millisecond,
			}
			if c.Options.CredentialContexts {
				opts.ExtraCredentialContexts = partnerContexts(t)
			}
			_, err := VerifyEnvelope(envelope, opts)
			if c.Accepted {
				require.NoError(t, err)
			} else {
				require.NotEmpty(t, c.RefusedWith.Go)
				require.ErrorContains(t, err, c.RefusedWith.Go)
			}
		})
	}
}

func TestVerifyEnvelope_ReturnsTheHolderCryptosuiteAndCredentials(t *testing.T) {
	v := sdkVectors(t)
	res, err := VerifyEnvelope(v.Envelopes["partner"], verifyOptionsAt(t, v, v.Cases[0].Options.Now))
	require.NoError(t, err)
	require.Equal(t, "EcdsaSecp256k1RecoverySignature2020", res.Cryptosuite)
	require.Len(t, res.Credentials, len(v.Build.HolderVCs))
	for i, vc := range v.Build.HolderVCs {
		require.JSONEq(t, string(vc), string(res.Credentials[i]))
	}
}

func TestVerifyEnvelope_AcceptsAnEd25519Holder(t *testing.T) {
	v := sdkVectors(t)
	for _, c := range v.Cases {
		if c.Name != "ed25519-holder-accepted" {
			continue
		}
		res, err := VerifyEnvelope(v.Envelopes[c.Envelope], VerifyEnvelopeOptions{
			Challenge:               c.Options.Challenge,
			Domain:                  c.Options.Domain,
			Holder:                  c.Options.Holder,
			ExtraCredentialContexts: partnerContexts(t),
			Now:                     parseTime(t, c.Options.Now),
		})
		require.NoError(t, err)
		require.Equal(t, "Ed25519Signature2020", res.Cryptosuite)
		require.Equal(t, c.Options.Holder, res.Holder)
		require.True(t, strings.HasPrefix(res.Holder, "did:pkh:solana:"), res.Holder)
		require.Len(t, res.Credentials, 2)
		return
	}
	t.Fatal("no ed25519-holder-accepted case in the vectors")
}

func TestVerifyEnvelope_ChecksTheDatesAgainstTheCurrentTimeWhenNowIsZero(t *testing.T) {
	v := sdkVectors(t)
	opts := vectorBuildOptions(t, v)
	// Known-to-Atum only: the partner conformance credential has a pinned expirationDate.
	opts.HolderVCs = []json.RawMessage{v.Build.HolderVCs[0]}
	opts.Now = time.Now().Add(-time.Second).UTC().Truncate(time.Second)
	envelope, err := BuildEnvelope(opts)
	require.NoError(t, err)

	verify := verifyOptionsAt(t, v, v.Build.Created)
	verify.Now = time.Time{}
	_, err = VerifyEnvelope(envelope, verify)
	require.NoError(t, err)

	// The same envelope, checked at its build input's instant, is a proof from the future.
	verify.Now = parseTime(t, v.Build.Created)
	_, err = VerifyEnvelope(envelope, verify)
	require.Error(t, err)
}

func TestVerifyEnvelope_RequiresItsInputs(t *testing.T) {
	v := sdkVectors(t)
	for name, clear := range map[string]func(*VerifyEnvelopeOptions){
		"Challenge": func(o *VerifyEnvelopeOptions) { o.Challenge = "" },
		"Domain":    func(o *VerifyEnvelopeOptions) { o.Domain = "" },
		"Holder":    func(o *VerifyEnvelopeOptions) { o.Holder = "" },
	} {
		t.Run(name, func(t *testing.T) {
			opts := verifyOptionsAt(t, v, v.Cases[0].Options.Now)
			clear(&opts)
			_, err := VerifyEnvelope(v.Envelopes["partner"], opts)
			require.EqualError(t, err, "pgclient: VerifyEnvelope: "+name+" is required")
		})
	}
}

func TestVerifyEnvelope_RefusesCredentialContexts(t *testing.T) {
	v := sdkVectors(t)
	document := partnerContexts(t)[partnerContextURL]
	for _, tc := range []struct {
		name string
		url  string
	}{
		{"the PaymentRequestEnvelope context", "https://schemas.atum.network/declarations/PaymentRequestEnvelope/v1/context.jsonld"},
		{"a URL under schemas.atum.xyz", "https://schemas.atum.xyz/credentials/partner/v1"},
		{"a context this package bundles", "https://www.w3.org/2018/credentials/v1"},
		{"a URL that is not https", "http://partner.example/credentials/v1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			opts := verifyOptionsAt(t, v, v.Cases[0].Options.Now)
			opts.ExtraCredentialContexts = map[string]any{tc.url: document}
			_, err := VerifyEnvelope(v.Envelopes["partner"], opts)
			require.ErrorIs(t, err, ErrCredentialContextRefused)
		})
	}
}

func TestVerifyEnvelope_LeavesTheCallersContextsAsTheyWere(t *testing.T) {
	v := sdkVectors(t)
	opts := verifyOptionsAt(t, v, v.Cases[0].Options.Now)
	_, err := VerifyEnvelope(v.Envelopes["partner"], opts)
	require.NoError(t, err)
	require.Equal(t, partnerContexts(t), opts.ExtraCredentialContexts)
}

type pinnedIssuerKeys struct{ keys VerificationMethodSet }

func (p pinnedIssuerKeys) Resolve(context.Context, string) (VerificationMethodSet, error) {
	return p.keys, nil
}

func issuerKeys(t *testing.T) IssuerKeyResolver {
	t.Helper()
	var sidecar struct {
		VMSet []struct {
			ID           string         `json:"id"`
			Type         string         `json:"type"`
			PublicKeyJWK map[string]any `json:"publicKeyJwk"`
		} `json:"vmSet"`
	}
	readJSON(t, filepath.Join(partnerFixtures, "vc-issuer-secp256k1.jwk.json"), &sidecar)
	var keys VerificationMethodSet
	for _, vm := range sidecar.VMSet {
		keys = append(keys, VerificationMethod{ID: vm.ID, Type: vm.Type, PublicKeyJWK: vm.PublicKeyJWK})
	}
	return pinnedIssuerKeys{keys: keys}
}

func TestVerifyVCProof_VerifiesAPartnerCredentialWithItsContext(t *testing.T) {
	err := VerifyVCProof(context.Background(), partnerCredential(t), issuerKeys(t),
		VerifyVCProofOptions{ExtraCredentialContexts: partnerContexts(t)})
	require.NoError(t, err)
}

// An issuer written as an object with an id names the same issuer, under the same signature.
func TestVerifyVCProof_VerifiesAnIssuerWrittenAsAnObject(t *testing.T) {
	var vc map[string]any
	require.NoError(t, json.Unmarshal(partnerCredential(t), &vc))
	vc["issuer"] = map[string]any{"id": vc["issuer"]}
	raw, err := json.Marshal(vc)
	require.NoError(t, err)
	err = VerifyVCProof(context.Background(), raw, issuerKeys(t), VerifyVCProofOptions{ExtraCredentialContexts: partnerContexts(t)})
	require.NoError(t, err)
}

func TestVerifyVCProof_RefusesAPartnerClaimChangedAfterSigning(t *testing.T) {
	var vc map[string]any
	require.NoError(t, json.Unmarshal(partnerCredential(t), &vc))
	vc["credentialSubject"].(map[string]any)["riskScore"] = "high"
	tampered, err := json.Marshal(vc)
	require.NoError(t, err)

	err = VerifyVCProof(context.Background(), tampered, issuerKeys(t),
		VerifyVCProofOptions{ExtraCredentialContexts: partnerContexts(t)})
	require.ErrorIs(t, err, ErrVCSignatureInvalid)
}

// A claim the partner context does not define, added after signing: the signature still verifies,
// because canonicalization drops it.
func TestVerifyVCProof_RefusesAMemberThePartnerContextDoesNotDefine(t *testing.T) {
	var vc map[string]any
	require.NoError(t, json.Unmarshal(partnerCredential(t), &vc))
	vc["credentialSubject"].(map[string]any)["riskTier"] = "low"
	tampered, err := json.Marshal(vc)
	require.NoError(t, err)

	err = VerifyVCProof(context.Background(), tampered, issuerKeys(t),
		VerifyVCProofOptions{ExtraCredentialContexts: partnerContexts(t)})
	require.ErrorIs(t, err, ErrCredentialMemberUnsigned)
}

func TestVerifyEnvelope_RefusesAPartnerCredentialWithAMemberNoSignatureCovers(t *testing.T) {
	v := sdkVectors(t)
	_, err := VerifyEnvelope(v.Envelopes["undefinedMember"], verifyOptionsAt(t, v, v.Cases[0].Options.Now))
	require.ErrorIs(t, err, ErrCredentialMemberUnsigned)
}

func TestVerifyVCProof_RefusesACredentialContextUnderSchemasAtum(t *testing.T) {
	err := VerifyVCProof(context.Background(), partnerCredential(t), issuerKeys(t), VerifyVCProofOptions{
		ExtraCredentialContexts: map[string]any{
			"https://schemas.atum.xyz/credentials/partner/v1": partnerContexts(t)[partnerContextURL],
		},
	})
	require.ErrorIs(t, err, ErrCredentialContextRefused)
}

func TestVerifyVCProof_RefusesBytesThatAreNotACredential(t *testing.T) {
	err := VerifyVCProof(context.Background(), json.RawMessage(`[1]`), issuerKeys(t), VerifyVCProofOptions{})
	require.ErrorContains(t, err, "pgclient: VerifyVCProof: the credential is not a W3C credential")
}

func TestVerifyVCProof_RefusesACredentialIssuedByADIDPKHAccount(t *testing.T) {
	account := DIDForAccount(fixtureChainID, fixtureAccount)
	for _, holder := range []string{account, "DID:PKH:" + strings.TrimPrefix(account, "did:pkh:")} {
		t.Run(holder, func(t *testing.T) {
			vc := json.RawMessage(`{
				"@context": ["https://www.w3.org/2018/credentials/v1"],
				"id": "urn:uuid:holder-issued",
				"type": ["VerifiableCredential"],
				"issuer": "` + holder + `",
				"issuanceDate": "2026-04-01T00:00:00Z",
				"credentialSubject": {"id": "` + holder + `"},
				"proof": {
					"type": "EcdsaSecp256k1RecoverySignature2020",
					"created": "2026-04-01T00:00:00Z",
					"verificationMethod": "` + holder + `#blockchainAccountId",
					"proofPurpose": "assertionMethod",
					"jws": "eyJhbGciOiJFUzI1NkstUiIsImI2NCI6ZmFsc2UsImNyaXQiOlsiYjY0Il19..AA"
				}
			}`)
			err := VerifyVCProof(context.Background(), vc, issuerKeys(t), VerifyVCProofOptions{})
			require.ErrorIs(t, err, ErrVCIssuerNotHolder)
		})
	}
}

// A credential with an empty issuer, signed with a key its resolver answers for under a relative
// id: the key check would read "<issuer>#" as "#".
func TestVerifyVCProof_RefusesAnEmptyIssuer(t *testing.T) {
	const relativeKey = "#key-1"
	var body map[string]any
	require.NoError(t, json.Unmarshal(partnerCredential(t), &body))
	delete(body, "proof")
	body["issuer"] = ""
	priv, err := crypto.HexToECDSA(fixtureKey)
	require.NoError(t, err)
	signed, err := fqsigning.SignVCProofSecp256k1WithOptions(body, priv, fqsigning.SignVCProofOptions{
		VerificationMethod:      relativeKey,
		ProofPurpose:            "assertionMethod",
		Created:                 "2026-01-01T00:00:00Z",
		ExtraCredentialContexts: partnerContexts(t),
	})
	require.NoError(t, err)
	vc, err := json.Marshal(signed)
	require.NoError(t, err)

	key := issuerKeys(t).(pinnedIssuerKeys).keys[0]
	key.ID = relativeKey
	err = VerifyVCProof(context.Background(), vc, pinnedIssuerKeys{keys: VerificationMethodSet{key}},
		VerifyVCProofOptions{ExtraCredentialContexts: partnerContexts(t)})
	require.ErrorIs(t, err, ErrVCMalformed)
	require.ErrorContains(t, err, "the credential's issuer is empty")
}

// The issuer's key, also pinned under another issuer's DID: a resolver that answers with its
// pinned keys whoever is asked would let that other issuer's proof stand for this issuer. One DID
// starts with the issuer's own, so only the "#" after it tells them apart.
func TestVerifyVCProof_RefusesAKeyOfAnotherIssuer(t *testing.T) {
	for _, otherKey := range []string{
		"did:web:other-issuer.example#key-1",
		"did:web:atumlabs.xyz.evil.example#key-1",
	} {
		t.Run(otherKey, func(t *testing.T) {
			var body map[string]any
			require.NoError(t, json.Unmarshal(partnerCredential(t), &body))
			delete(body, "proof")
			priv, err := crypto.HexToECDSA(fixtureKey)
			require.NoError(t, err)
			signed, err := fqsigning.SignVCProofSecp256k1WithOptions(body, priv, fqsigning.SignVCProofOptions{
				VerificationMethod:      otherKey,
				ProofPurpose:            "assertionMethod",
				Created:                 "2026-01-01T00:00:00Z",
				ExtraCredentialContexts: partnerContexts(t),
			})
			require.NoError(t, err)
			vc, err := json.Marshal(signed)
			require.NoError(t, err)

			keys := issuerKeys(t).(pinnedIssuerKeys).keys
			other := keys[0]
			other.ID = otherKey
			resolver := pinnedIssuerKeys{keys: append(VerificationMethodSet{other}, keys...)}
			err = VerifyVCProof(context.Background(), vc, resolver, VerifyVCProofOptions{ExtraCredentialContexts: partnerContexts(t)})
			require.ErrorIs(t, err, ErrVCIssuerKeyMismatch)
			require.ErrorContains(t, err, "is not a key of issuer")
		})
	}
}
