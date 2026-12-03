package options

import "github.com/spf13/pflag"

type Options struct {
	Addr       string
	PathPrefix string
}

// Default returns the options by value; AddFlags lets the command line override them.
func Default() Options {
	return Options{Addr: ":8080", PathPrefix: "/api"}
}

func (o *Options) AddFlags(fs *pflag.FlagSet) {
	fs.StringVar(&o.PathPrefix, "path-prefix", o.PathPrefix, "API path prefix")
	fs.StringVar(&o.Addr, "addr", o.Addr, "listen address")
}
