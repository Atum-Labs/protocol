module github.com/atum-labs/protocol/schemas/declarations/AuthorizationResponse/v1/bindings/go

go 1.23

require github.com/xeipuuv/gojsonschema v1.2.0

require (
	github.com/xeipuuv/gojsonpointer v0.0.0-20180127040702-4e3ac2762d5f // indirect
	github.com/xeipuuv/gojsonreference v0.0.0-20180127040603-bd5ef7bd5415 // indirect
)

require github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go v0.2.0

replace github.com/atum-labs/protocol/schemas/declarations/PaymentRequest/v1/bindings/go => ../../../../PaymentRequest/v1/bindings/go
