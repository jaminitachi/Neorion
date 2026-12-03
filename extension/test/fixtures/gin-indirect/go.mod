module example.org/indirect

go 1.22

require (
    github.com/gin-gonic/gin v1.10.0
    github.com/spf13/cobra v1.8.1
    example.org/sdk v0.0.0
)

replace example.org/sdk => ./sdk
