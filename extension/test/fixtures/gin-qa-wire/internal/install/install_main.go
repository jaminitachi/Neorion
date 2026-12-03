package install

import (
	"fmt"
	"os"
)

var port = "80"

// Run serves the setup wizard until the configuration file is written.
func Run(configPath string) {
	if len(os.Getenv("INSTALL_PORT")) > 0 {
		port = os.Getenv("INSTALL_PORT")
	}
	installServer := NewInstallHTTPServer()
	fmt.Printf("[SUCCESS] qa installation service will run at: http://localhost:%s/install/ \n", port)
	if err := installServer.Run(":" + port); err != nil {
		panic(err)
	}
}
