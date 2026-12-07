package validation

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/xeipuuv/gojsonschema"
)

// widgetSchema is a small synthetic schema: kind is required and must be a string.
const widgetSchema = `{
	"type": "object",
	"required": ["kind"],
	"properties": {"kind": {"type": "string"}}
}`

const widgetTitle = "widget"

// countingLoaders returns compile and rules funcs that load widgetSchema and count their calls.
func countingLoaders(t *testing.T) (compile func() (*gojsonschema.Schema, error), rules func() (*MemberRules, error), compiles, ruleLoads *atomic.Int32) {
	t.Helper()
	compiles, ruleLoads = new(atomic.Int32), new(atomic.Int32)
	compile = func() (*gojsonschema.Schema, error) {
		compiles.Add(1)
		return gojsonschema.NewSchema(gojsonschema.NewBytesLoader([]byte(widgetSchema)))
	}
	rules = func() (*MemberRules, error) {
		ruleLoads.Add(1)
		return NewMemberRules([]byte(widgetSchema), nil)
	}
	return compile, rules, compiles, ruleLoads
}

// validate calls v.Validate and turns a panic into a test failure: Validate must never panic.
func validate(t *testing.T, v *Validator, document string) error {
	t.Helper()
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("Validate panicked: %v", r)
		}
	}()
	return v.Validate([]byte(document))
}

func requireFault(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected %q, got nil", want)
	}
	if err.Error() != want {
		t.Fatalf("error is %q, want %q", err.Error(), want)
	}
	requireOnlyFault(t, err)
}

// requireOnlyFault asserts the error is a validator fault and not a refused document.
func requireOnlyFault(t *testing.T, err error) {
	t.Helper()
	if !errors.Is(err, ErrValidatorFault) {
		t.Fatalf("error %v does not unwrap to ErrValidatorFault", err)
	}
	if errors.Is(err, ErrInvalidDocument) {
		t.Fatalf("error %v unwraps to ErrInvalidDocument, but the document was never judged", err)
	}
}

// requireOnlyRefusal asserts the error is a refused document and not a validator fault.
func requireOnlyRefusal(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected %q, got nil", want)
	}
	if err.Error() != want {
		t.Fatalf("error is %q, want %q", err.Error(), want)
	}
	if !errors.Is(err, ErrInvalidDocument) {
		t.Fatalf("error %v does not unwrap to ErrInvalidDocument", err)
	}
	if errors.Is(err, ErrValidatorFault) {
		t.Fatalf("error %v unwraps to ErrValidatorFault, but the document was judged", err)
	}
}

// The two sentinels partition every error Validate returns, so neither may match the other.
func TestErrValidatorFaultIsADistinctSentinel(t *testing.T) {
	if ErrValidatorFault == nil {
		t.Fatal("ErrValidatorFault is nil")
	}
	if errors.Is(ErrValidatorFault, ErrInvalidDocument) || errors.Is(ErrInvalidDocument, ErrValidatorFault) {
		t.Fatal("ErrValidatorFault and ErrInvalidDocument match each other")
	}
}

// Construction loads nothing; the first use loads the schema and the rules once, and later uses
// reuse them.
func TestNewValidatorLoadsLazilyAndOnce(t *testing.T) {
	compile, rules, compiles, ruleLoads := countingLoaders(t)
	v := NewValidator(widgetTitle, compile, rules)
	if compiles.Load() != 0 || ruleLoads.Load() != 0 {
		t.Fatalf("NewValidator loaded eagerly: compile %d, rules %d", compiles.Load(), ruleLoads.Load())
	}
	for i := 0; i < 3; i++ {
		if err := validate(t, v, `{"kind":"a"}`); err != nil {
			t.Fatalf("a valid document must validate: %v", err)
		}
	}
	schema, err := v.Schema()
	if err != nil || schema == nil {
		t.Fatalf("Schema() = %v, %v; want the compiled schema", schema, err)
	}
	if compiles.Load() != 1 || ruleLoads.Load() != 1 {
		t.Fatalf("loaded compile %d times and rules %d times, want once each", compiles.Load(), ruleLoads.Load())
	}
}

// Schema returns the schema the compile func produced, loading it on first use.
func TestValidatorSchemaReturnsTheCompiledSchema(t *testing.T) {
	compiled, err := gojsonschema.NewSchema(gojsonschema.NewBytesLoader([]byte(widgetSchema)))
	if err != nil {
		t.Fatal(err)
	}
	compiles := 0
	v := NewValidator(widgetTitle, func() (*gojsonschema.Schema, error) {
		compiles++
		return compiled, nil
	}, func() (*MemberRules, error) { return NewMemberRules([]byte(widgetSchema), nil) })
	for i := 0; i < 2; i++ {
		got, err := v.Schema()
		if err != nil {
			t.Fatal(err)
		}
		if got != compiled {
			t.Fatal("Schema() did not return the schema the compile func produced")
		}
	}
	if compiles != 1 {
		t.Fatalf("compile called %d times, want 1", compiles)
	}
}

// A failure to load is a fault of the validator, reported with the title and the cause, and the
// same failure is returned on every later call without loading again.
func TestValidatorReportsALoadFailureAsAFault(t *testing.T) {
	cases := map[string]struct {
		compileErr error
		rulesErr   error
		cause      string
	}{
		"schema fails to compile": {compileErr: errors.New("schema is broken"), cause: "schema is broken"},
		"rules fail to load":      {rulesErr: errors.New("rules are broken"), cause: "rules are broken"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			compiles, ruleLoads := 0, 0
			v := NewValidator(widgetTitle, func() (*gojsonschema.Schema, error) {
				compiles++
				if c.compileErr != nil {
					return nil, c.compileErr
				}
				return gojsonschema.NewSchema(gojsonschema.NewBytesLoader([]byte(widgetSchema)))
			}, func() (*MemberRules, error) {
				ruleLoads++
				if c.rulesErr != nil {
					return nil, c.rulesErr
				}
				return NewMemberRules([]byte(widgetSchema), nil)
			})
			want := "failed to load the widget schema: " + c.cause
			for i := 0; i < 2; i++ {
				requireFault(t, validate(t, v, `{"kind":"a"}`), want)
			}
			if compiles > 1 || ruleLoads > 1 {
				t.Fatalf("loaded compile %d times and rules %d times, want at most once each", compiles, ruleLoads)
			}
			schema, err := schemaNoPanic(t, v)
			if schema != nil {
				t.Fatal("Schema() returned a schema after a load failure")
			}
			requireFault(t, err, want)
		})
	}
}

// A panic while loading is caught and reported as a fault; Validate never panics. The panic is
// cached as the load result: Schema reports it, every later Validate returns it again, and the
// loaders are not called again.
func TestValidatorReportsAPanicWhileLoadingAsAFault(t *testing.T) {
	cases := map[string]struct {
		compilePanics bool
		want          string
	}{
		"compile panics": {compilePanics: true, want: "widget could not be validated: compile exploded"},
		"rules panic":    {compilePanics: false, want: "widget could not be validated: rules exploded"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			compiles, ruleLoads := 0, 0
			v := NewValidator(widgetTitle, func() (*gojsonschema.Schema, error) {
				compiles++
				if c.compilePanics {
					panic("compile exploded")
				}
				return gojsonschema.NewSchema(gojsonschema.NewBytesLoader([]byte(widgetSchema)))
			}, func() (*MemberRules, error) {
				ruleLoads++
				if !c.compilePanics {
					panic("rules exploded")
				}
				return NewMemberRules([]byte(widgetSchema), nil)
			})
			for i := 0; i < 3; i++ {
				requireFault(t, validate(t, v, `{"kind":"a"}`), c.want)
			}
			schema, err := schemaNoPanic(t, v)
			if schema != nil {
				t.Fatal("Schema() returned a schema after a load-time panic")
			}
			requireFault(t, err, c.want)
			requireFault(t, validate(t, v, `{"kind":"a"}`), c.want)
			if compiles > 1 || ruleLoads > 1 {
				t.Fatalf("loaded compile %d times and rules %d times after a panic, want at most once each", compiles, ruleLoads)
			}
		})
	}
}

// schemaNoPanic calls v.Schema and turns a panic into a test failure.
func schemaNoPanic(t *testing.T, v *Validator) (*gojsonschema.Schema, error) {
	t.Helper()
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("Schema panicked: %v", r)
		}
	}()
	return v.Schema()
}

// A panic between the member rules and the schema is caught and reported with %v of the panic
// value, whatever its type.
func TestValidatorReportsAPanicBeforeTheSchemaAsAFault(t *testing.T) {
	cases := map[string]struct {
		value any
		want  string
	}{
		"string value": {"seam exploded", "widget could not be validated: seam exploded"},
		"error value":  {errors.New("seam error"), "widget could not be validated: seam error"},
		"int value":    {42, "widget could not be validated: 42"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			compile, rules, _, _ := countingLoaders(t)
			v := NewValidator(widgetTitle, compile, rules)
			v.BeforeSchema = func() { panic(c.value) }
			requireFault(t, validate(t, v, `{"kind":"a"}`), c.want)
		})
	}
}

// The panic value being an error does not make the fault unwrap to it as a refusal: a panic
// carrying ErrInvalidDocument is still only a fault.
func TestValidatorFaultDoesNotUnwrapToAPanickedRefusal(t *testing.T) {
	compile, rules, _, _ := countingLoaders(t)
	v := NewValidator(widgetTitle, compile, rules)
	v.BeforeSchema = func() { panic(ErrInvalidDocument) }
	err := validate(t, v, `{"kind":"a"}`)
	if err == nil {
		t.Fatal("expected a fault, got nil")
	}
	requireOnlyFault(t, err)
}

// The hook runs only once the member rules have passed, and before the schema: a document the
// member rules refuse never reaches it, and a document the schema would refuse does.
func TestValidatorRunsBeforeSchemaBetweenTheRulesAndTheSchema(t *testing.T) {
	compile, rules, _, _ := countingLoaders(t)
	v := NewValidator(widgetTitle, compile, rules)
	calls := 0
	v.BeforeSchema = func() { calls++ }

	requireOnlyRefusal(t, validate(t, v, `{"kind":"a","KIND":"b"}`),
		"ambiguous member $.KIND: two members of one object fold to the same name")
	if calls != 0 {
		t.Fatalf("BeforeSchema ran %d times for a document the member rules refused", calls)
	}
	requireOnlyRefusal(t, validate(t, v, `{}`), "validation error: kind is required")
	if calls != 1 {
		t.Fatalf("BeforeSchema ran %d times, want once before the schema refused", calls)
	}
	if err := validate(t, v, `{"kind":"a"}`); err != nil {
		t.Fatalf("a valid document must validate: %v", err)
	}
	if calls != 2 {
		t.Fatalf("BeforeSchema ran %d times, want twice", calls)
	}
}

// With no hook set the verdicts are the ordinary ones, each a refusal and never a fault.
func TestValidatorWithoutAHookGivesOrdinaryVerdicts(t *testing.T) {
	compile, rules, _, _ := countingLoaders(t)
	v := NewValidator(widgetTitle, compile, rules)
	if v.BeforeSchema != nil {
		t.Fatal("NewValidator set BeforeSchema; it is a test seam and must start nil")
	}
	if err := validate(t, v, `{"kind":"a"}`); err != nil {
		t.Fatalf("a valid document must validate: %v", err)
	}
	requireOnlyRefusal(t, validate(t, v, `{"kind":1}`), "validation error: kind: Invalid type. Expected: string, given: integer")
	requireOnlyRefusal(t, validate(t, v, `{"Kind":"a"}`), "member $.Kind folds to the declared member \"kind\" but is spelled differently")
	requireOnlyRefusal(t, validate(t, v, `{"kind":1e999}`), "number at $.kind is outside the range a float64 can hold")
	err := validate(t, v, `{"kind":`)
	if !errors.Is(err, ErrInvalidDocument) || errors.Is(err, ErrValidatorFault) {
		t.Fatalf("invalid JSON gave %v, want a refusal and not a fault", err)
	}
}

// Concurrent first uses share one load.
func TestValidatorLoadsOnceUnderConcurrentFirstUse(t *testing.T) {
	compile, rules, compiles, ruleLoads := countingLoaders(t)
	v := NewValidator(widgetTitle, compile, rules)
	const goroutines = 32
	start := make(chan struct{})
	errs := make(chan error, goroutines)
	var wg sync.WaitGroup
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			errs <- v.Validate([]byte(`{"kind":"a"}`))
		}()
	}
	close(start)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("a valid document must validate: %v", err)
		}
	}
	if compiles.Load() != 1 || ruleLoads.Load() != 1 {
		t.Fatalf("loaded compile %d times and rules %d times, want once each", compiles.Load(), ruleLoads.Load())
	}
}
