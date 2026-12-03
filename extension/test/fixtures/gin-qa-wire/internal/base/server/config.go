package server

// Server holds the HTTP listener settings.
type Server struct {
	HTTP *HTTP `yaml:"http"`
}

type HTTP struct {
	Addr string `yaml:"addr"`
}

// UI holds the public URLs of the web UI.
type UI struct {
	BaseURL   string `yaml:"base_url"`
	PublicURL string `yaml:"public_url"`
	APIURL    string `yaml:"api_url"`
}
