.PHONY: test lint

# The award-hash Go module is a pure keccak256 over ethers-style primitives. The
# one JSON-LD context it carries, the AwardRequestEnvelope snapshot, is compared
# with the declaration's own file by award_request_envelope_test.go rather than a
# verify-context step. Its conformance_test.go pins ComputeAwardHash to the
# frozen vectors in ../../../conformance/award-hash-golden.json (the same file the
# TS port asserts against).

test:
	go test ./...

lint:
	go mod tidy
	git diff --exit-code -- go.mod go.sum
	golangci-lint run
