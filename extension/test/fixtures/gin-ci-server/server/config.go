package server

// Config holds the settings every package reads after startup.
var Config = struct {
	Server struct {
		Addr     string
		RootPath string
		Open     bool
	}
	Pipeline struct {
		DefaultTimeout int64
	}
}{}
