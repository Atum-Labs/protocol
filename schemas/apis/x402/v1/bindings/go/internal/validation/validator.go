package validation

import (
	"errors"
	"fmt"
	"sync"

	"github.com/xeipuuv/gojsonschema"
)

// ErrValidatorFault is what an error unwraps to when the validator could not judge the document:
// its schema failed to load, or something failed inside it. It is the validator's fault, not the
// document's, so it never unwraps to ErrInvalidDocument.
var ErrValidatorFault = errors.New("validator fault")

// fault is an error with an exact message that unwraps to ErrValidatorFault and nothing else, so
// a panic value or load error that happens to be ErrInvalidDocument cannot make a fault read as
// a refusal.
type fault struct{ message string }

func (f *fault) Error() string { return f.message }
func (f *fault) Unwrap() error { return ErrValidatorFault }

// Validator runs a schema's member rules and then the schema itself, loading both once, on first
// use. Every error it returns unwraps to exactly one of ErrInvalidDocument and ErrValidatorFault.
type Validator struct {
	// BeforeSchema, when set, runs after the member rules pass and before the schema. It is nil in
	// production; tests set it to make a failure happen inside Validate.
	BeforeSchema func()

	title   string
	compile func() (*gojsonschema.Schema, error)
	loadFn  func() (*MemberRules, error)

	once    sync.Once
	schema  *gojsonschema.Schema
	rules   *MemberRules
	loadErr error
}

// NewValidator returns a Validator for the schema named title. compile and rules are called once,
// on first use, never here.
func NewValidator(
	title string,
	compile func() (*gojsonschema.Schema, error),
	rules func() (*MemberRules, error),
) *Validator {
	return &Validator{title: title, compile: compile, loadFn: rules}
}

func (v *Validator) load() {
	v.once.Do(func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				v.schema, v.rules = nil, nil
				v.loadErr = &fault{message: fmt.Sprintf("%s could not be validated: %v", v.title, recovered)}
			}
		}()
		schema, err := v.compile()
		if err != nil {
			v.loadErr = &fault{message: fmt.Sprintf("failed to load the %s schema: %v", v.title, err)}
			return
		}
		rules, err := v.loadFn()
		if err != nil {
			v.loadErr = &fault{message: fmt.Sprintf("failed to load the %s schema: %v", v.title, err)}
			return
		}
		v.schema, v.rules = schema, rules
	})
}

// Schema returns the compiled schema, or the error that kept it from loading.
func (v *Validator) Schema() (*gojsonschema.Schema, error) {
	v.load()
	return v.schema, v.loadErr
}

// Validate refuses a document its member rules or its schema reject, with an error that unwraps to
// ErrInvalidDocument. It never panics: a failure inside it, or a schema that did not load, is
// returned as an error that unwraps to ErrValidatorFault instead.
func (v *Validator) Validate(document []byte) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = &fault{message: fmt.Sprintf("%s could not be validated: %v", v.title, recovered)}
		}
	}()

	v.load()
	if v.loadErr != nil {
		return v.loadErr
	}
	if err := v.rules.Check(document); err != nil {
		return err
	}
	if v.BeforeSchema != nil {
		v.BeforeSchema()
	}
	result, err := v.schema.Validate(gojsonschema.NewBytesLoader(document))
	if err != nil {
		return Refused(fmt.Errorf("schema validation failed: %w", err))
	}
	if !result.Valid() {
		return FormatErrors(result.Errors())
	}
	return nil
}
