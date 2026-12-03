package jobs

import (
	"example.com/fleetctl/internal/config"
	"example.com/fleetctl/internal/store"
)

func Cleanup(cfg config.Config) {
	st := store.Open(cfg.DSN)
	defer st.Close()
	_ = st.Run("DELETE FROM items WHERE expired")
}

func Compact() {
	st := store.Open("")
	defer st.Close()
	_ = st.Run("VACUUM")
}
