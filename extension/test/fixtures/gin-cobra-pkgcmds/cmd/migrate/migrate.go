package migrate

import (
	"bytes"
	"log"
	"os"
	"text/template"

	"example.com/adminsvc/common/config"
	"example.com/adminsvc/common/gen"
	"github.com/acme/sdk"
	"github.com/spf13/cobra"
)

var (
	configYml string
	generate  bool
	StartCmd  = &cobra.Command{
		Use:   "migrate",
		Short: "Initialize the database",
		Run: func(cmd *cobra.Command, args []string) {
			run()
		},
	}
)

func init() {
	StartCmd.PersistentFlags().StringVarP(&configYml, "config", "c", "config/settings.yml", "config file")
	StartCmd.PersistentFlags().BoolVarP(&generate, "generate", "g", false, "generate migration file")
}

func run() {
	if !generate {
		config.Setup(configYml)
		migrateModels()
		return
	}
	genFile()
}

func migrateModels() {
	log.Println("engine", sdk.Runtime.GetEngine())
	t3 := gen.Tools["migrate"]
	_ = t3.Execute()
}

func genFile() error {
	t1, err := template.ParseFiles("template/migrate.template")
	if err != nil {
		return err
	}
	m := map[string]string{"Package": "version"}
	var b1 bytes.Buffer
	err = t1.Execute(&b1, m)
	t2 := gen.Template("x")
	_ = t2.Execute(os.Stdout, m)
	return gen.Write(b1.String())
}
