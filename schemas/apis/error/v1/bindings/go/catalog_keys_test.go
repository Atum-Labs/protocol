package atumerror

import (
	"bytes"
	"encoding/json"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// The README publishes how many catalog keys share each prefix and suffix it lists.
// Adding a key changes a count, and nothing else notices.
func TestReadmeCategoryCountsMatchTheCatalog(t *testing.T) {
	readme, err := os.ReadFile("../../README.md")
	if err != nil {
		t.Fatal(err)
	}
	line := regexp.MustCompile("(?m)^- \\*\\*`(\\*_)?([A-Z_]+?)(_\\*)?`\\*\\* \\((\\d+)\\)")
	matches := line.FindAllStringSubmatch(string(readme), -1)
	if len(matches) == 0 {
		t.Fatal("README lists no category counts; the pattern no longer matches its format")
	}
	for _, m := range matches {
		suffix, name := m[1] != "", m[2]
		want, _ := strconv.Atoi(m[4])
		label := name + "_*"
		if suffix {
			label = "*_" + name
		}
		got := 0
		for key := range catalog.Entries {
			// The bare word counts too: the README lists NOT_FOUND under *_NOT_FOUND.
			if key == name || suffix && strings.HasSuffix(key, "_"+name) || !suffix && strings.HasPrefix(key, name+"_") {
				got++
			}
		}
		if got != want {
			t.Errorf("README says %s has %d catalog keys; the catalog has %d", label, want, got)
		}
	}
}

// encoding/json keeps the last of two equal keys, so an entry added under a key that
// already exists replaces the earlier entry for every producer that returns it, and
// every test that reads the decoded catalog stays green. Only the raw document shows
// the repeat.
func TestCatalogEntriesHaveUniqueKeys(t *testing.T) {
	if dups := duplicateEntryKeys(t, []byte(catalogJSON)); len(dups) > 0 {
		t.Errorf("catalog.json repeats entry keys %v: the later entry silently replaces the earlier one", dups)
	}
}

// The guard has to see a repeat, or the test above passes for a catalog that has one.
func TestDuplicateEntryKeysSeesARepeat(t *testing.T) {
	doc := []byte(`{"version":1,"entries":{"A":{"public_code":"A"},"B":{"public_code":"B"},"A":{"public_code":"C"}}}`)
	dups := duplicateEntryKeys(t, doc)
	if len(dups) != 1 || dups[0] != "A" {
		t.Errorf("duplicateEntryKeys = %v, want [A]", dups)
	}
}

// duplicateEntryKeys returns the keys that appear more than once in the top-level
// "entries" object of a catalog document, in the order their repeats appear.
func duplicateEntryKeys(t *testing.T, doc []byte) []string {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(doc))
	next := func() json.Token {
		tok, err := dec.Token()
		if err != nil {
			t.Fatalf("reading the catalog document: %v", err)
		}
		return tok
	}
	if d, ok := next().(json.Delim); !ok || d != '{' {
		t.Fatal("catalog document is not a JSON object")
	}
	for dec.More() {
		key, _ := next().(string)
		if key != "entries" {
			var skip json.RawMessage
			if err := dec.Decode(&skip); err != nil {
				t.Fatalf("reading %q: %v", key, err)
			}
			continue
		}
		if d, ok := next().(json.Delim); !ok || d != '{' {
			t.Fatal(`"entries" is not a JSON object`)
		}
		seen := map[string]bool{}
		var dups []string
		for dec.More() {
			name, _ := next().(string)
			if seen[name] {
				dups = append(dups, name)
			}
			seen[name] = true
			var skip json.RawMessage
			if err := dec.Decode(&skip); err != nil {
				t.Fatalf("reading entry %q: %v", name, err)
			}
		}
		return dups
	}
	t.Fatal(`catalog document has no "entries" object`)
	return nil
}
