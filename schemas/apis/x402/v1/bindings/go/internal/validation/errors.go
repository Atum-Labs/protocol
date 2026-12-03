// Package validation formats JSON Schema results for the x402 validators.
package validation

import (
	"fmt"
	"strings"

	"github.com/xeipuuv/gojsonschema"
)

// FormatErrors renders gojsonschema results the way every Go validator in this repository does, so a
// caller sees the same message shape whichever schema refused the document. The error unwraps to
// ErrInvalidDocument.
func FormatErrors(errors []gojsonschema.ResultError) error {
	if len(errors) == 0 {
		return Refused(fmt.Errorf("validation failed with unknown errors"))
	}

	messages := make([]string, 0, len(errors))
	for _, err := range errors {
		field := err.Field()
		if field == "(root)" {
			messages = append(messages, err.Description())
			continue
		}
		messages = append(messages, fmt.Sprintf("%s: %s", field, err.Description()))
	}

	if len(messages) == 1 {
		return Refused(fmt.Errorf("validation error: %s", messages[0]))
	}
	return Refused(fmt.Errorf("validation errors: %s", strings.Join(messages, "; ")))
}
