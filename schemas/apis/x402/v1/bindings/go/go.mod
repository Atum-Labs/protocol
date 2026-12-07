module github.com/atum-labs/protocol/schemas/apis/x402/v1/bindings/go

go 1.24

toolchain go1.24.11

require (
	github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go v0.2.0
	github.com/go-viper/mapstructure/v2 v2.5.0
	github.com/xeipuuv/gojsonschema v1.2.0
)

require (
	github.com/xeipuuv/gojsonpointer v0.0.0-20180127040702-4e3ac2762d5f // indirect
	github.com/xeipuuv/gojsonreference v0.0.0-20180127040603-bd5ef7bd5415 // indirect
)

replace github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go => ../../../../../declarations/PaymentRequest/v1/bindings/go
