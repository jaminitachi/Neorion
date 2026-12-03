package config

var addr = ":8000"

func Setup(path string) {
	if path != "" {
		addr = ":8080"
	}
}

func Addr() string { return addr }
