package settings

var addr = ":8080"
var payloadLimit int64 = 8 << 20

func Init(path string) { _ = path }

func Addr() string { return addr }

func PayloadLimit() int64 { return payloadLimit }
