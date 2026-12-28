module github.com/atum-labs/protocol/schemas/declarations/FulfillmentQuote/v1/bindings/go/signing

go 1.25.0

require (
	github.com/atum-labs/protocol/contracts/stellar/bindings/go/escrow-encoding v0.1.0
	github.com/atum-labs/protocol/schemas/declarations/FulfillmentQuote/v1/bindings/go v0.2.0
	github.com/atum-labs/protocol/schemas/declarations/FulfillmentQuoteEnvelope/v1/bindings/go v0.2.0
	github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go v0.2.0
	github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go v0.2.0
	github.com/ethereum/go-ethereum v1.17.5
	github.com/mr-tron/base58 v1.3.0
	github.com/piprate/json-gold v0.5.0
)

require (
	github.com/ProjectZKM/Ziren/crates/go-runtime/zkvm_runtime v0.0.0-20251001021608-1fe7b43fc4d6 // indirect
	github.com/bits-and-blooms/bitset v1.20.0 // indirect
	github.com/consensys/gnark-crypto v0.18.1 // indirect
	github.com/crate-crypto/go-eth-kzg v1.5.0 // indirect
	github.com/decred/dcrd/dcrec/secp256k1/v4 v4.0.1 // indirect
	github.com/ethereum/c-kzg-4844/v2 v2.1.8 // indirect
	github.com/holiman/uint256 v1.3.2 // indirect
	github.com/pquerna/cachecontrol v0.0.0-20180517163645-1555304b9b35 // indirect
	github.com/supranational/blst v0.3.16 // indirect
	golang.org/x/crypto v0.55.0 // indirect
	golang.org/x/sync v0.19.0 // indirect
	golang.org/x/sys v0.47.0 // indirect
)

replace github.com/atum-labs/protocol/schemas/declarations/FulfillmentQuote/v1/bindings/go => ..

replace github.com/atum-labs/protocol/schemas/declarations/FulfillmentQuoteEnvelope/v1/bindings/go => ../../../../../FulfillmentQuoteEnvelope/v1/bindings/go

replace github.com/atum-labs/protocol/schemas/declarations/common/ld-data-integrity/go => ../../../../../common/ld-data-integrity/go

replace github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go => ../../../../../PaymentRequest/v1/bindings/go

replace github.com/atum-labs/protocol/contracts/stellar/bindings/go/escrow-encoding => ../../../../../../../contracts/stellar/bindings/go/escrow-encoding
