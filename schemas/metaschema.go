package main

import (
	"embed"
	"fmt"
	"io/fs"
	"sync"

	"github.com/xeipuuv/gojsonschema"
)

const metaSchemaURL = "https://json-schema.org/draft/2020-12/schema"

// Unmodified copies of the published draft 2020-12 meta-schemas. Linting must not depend on
// json-schema.org answering.
//
//go:embed metaschema/draft-2020-12
var metaSchemaFiles embed.FS

var loadMetaSchema = sync.OnceValues(func() (*gojsonschema.Schema, error) {
	loader := gojsonschema.NewSchemaLoader()
	err := fs.WalkDir(metaSchemaFiles, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := metaSchemaFiles.ReadFile(path)
		if err != nil {
			return err
		}
		if err := loader.AddSchemas(gojsonschema.NewBytesLoader(data)); err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return loader.Compile(gojsonschema.NewReferenceLoader(metaSchemaURL))
})
