package database

import (
	"errors"

	"gorm.io/gorm"
)

var DB *gorm.DB

// Generation counts schema changes; settings reads compare it to drop stale cached values.
var Generation int

func IsNotFound(err error) bool { return errors.Is(err, gorm.ErrRecordNotFound) }
