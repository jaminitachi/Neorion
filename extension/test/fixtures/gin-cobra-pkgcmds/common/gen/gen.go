package gen

import (
	"os"
	"text/template"
)

func Template(name string) *template.Template {
	return template.Must(template.New(name).Parse("{{.}}"))
}

func Write(body string) error {
	return os.WriteFile("out.go", []byte(body), 0o644)
}

type Runner interface{ Execute() error }

// Tools are the code generators by name. A Runner's Execute is not a cobra.Command's.
var Tools = map[string]Runner{}
