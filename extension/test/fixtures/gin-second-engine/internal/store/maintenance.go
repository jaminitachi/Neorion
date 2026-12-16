// Backfills that call each other inside transactions. The Gin second-engine test regenerates this file much larger.

package store

import (
	"example.org/twoengines/internal/database"
	"gorm.io/gorm"
)

type history struct {
	ID    int
	Value string
}

// tracker reports backfill progress while a maintenance step runs.
type tracker struct{ step, done int }

func newTracker(step int) *tracker { return &tracker{step: step} }

func (t *tracker) Start()    { t.done = 0 }
func (t *tracker) Stop()     { database.Generation++ }
func (t *tracker) Add(n int) { t.done += n }

func backfill0(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(0)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 0).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill1(tx); err != nil {
			return err
		}
		if err := backfill2(tx); err != nil {
			return err
		}
		if err := backfill3(tx); err != nil {
			return err
		}
		if err := backfill4(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill1(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(1)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 1).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill2(tx); err != nil {
			return err
		}
		if err := backfill3(tx); err != nil {
			return err
		}
		if err := backfill4(tx); err != nil {
			return err
		}
		if err := backfill5(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill2(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(2)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 2).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill3(tx); err != nil {
			return err
		}
		if err := backfill4(tx); err != nil {
			return err
		}
		if err := backfill5(tx); err != nil {
			return err
		}
		if err := backfill6(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill3(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(3)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 3).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill4(tx); err != nil {
			return err
		}
		if err := backfill5(tx); err != nil {
			return err
		}
		if err := backfill6(tx); err != nil {
			return err
		}
		if err := backfill7(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill4(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(4)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 4).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill5(tx); err != nil {
			return err
		}
		if err := backfill6(tx); err != nil {
			return err
		}
		if err := backfill7(tx); err != nil {
			return err
		}
		if err := backfill8(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill5(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(5)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 5).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill6(tx); err != nil {
			return err
		}
		if err := backfill7(tx); err != nil {
			return err
		}
		if err := backfill8(tx); err != nil {
			return err
		}
		if err := backfill9(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill6(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(6)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 6).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill7(tx); err != nil {
			return err
		}
		if err := backfill8(tx); err != nil {
			return err
		}
		if err := backfill9(tx); err != nil {
			return err
		}
		if err := backfill10(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill7(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(7)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 7).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill8(tx); err != nil {
			return err
		}
		if err := backfill9(tx); err != nil {
			return err
		}
		if err := backfill10(tx); err != nil {
			return err
		}
		if err := backfill11(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill8(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(8)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 8).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill9(tx); err != nil {
			return err
		}
		if err := backfill10(tx); err != nil {
			return err
		}
		if err := backfill11(tx); err != nil {
			return err
		}
		if err := backfill12(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill9(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(9)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 9).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill10(tx); err != nil {
			return err
		}
		if err := backfill11(tx); err != nil {
			return err
		}
		if err := backfill12(tx); err != nil {
			return err
		}
		if err := backfill13(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill10(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(10)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 10).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill11(tx); err != nil {
			return err
		}
		if err := backfill12(tx); err != nil {
			return err
		}
		if err := backfill13(tx); err != nil {
			return err
		}
		if err := backfill14(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill11(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(11)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 11).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill12(tx); err != nil {
			return err
		}
		if err := backfill13(tx); err != nil {
			return err
		}
		if err := backfill14(tx); err != nil {
			return err
		}
		if err := backfill15(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill12(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(12)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 12).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill13(tx); err != nil {
			return err
		}
		if err := backfill14(tx); err != nil {
			return err
		}
		if err := backfill15(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill13(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(13)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 13).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill14(tx); err != nil {
			return err
		}
		if err := backfill15(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill14(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(14)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 14).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		if err := backfill15(tx); err != nil {
			return err
		}
		return nil
	})
}

func backfill15(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		track := newTracker(15)
		track.Start()
		defer track.Stop()
		var rows []history
		if err := tx.Where("id > ?", 15).Find(&rows).Error; err != nil {
			return err
		}
		for _, h := range rows {
			tx.Model(&h).Update("value", h.Value)
			track.Add(1)
		}
		return nil
	})
}

func migration0(db *gorm.DB) error {
	if err := backfill0(db); err != nil {
		return err
	}
	if err := backfill1(db); err != nil {
		return err
	}
	if err := backfill2(db); err != nil {
		return err
	}
	if err := backfill3(db); err != nil {
		return err
	}
	return nil
}

func migration1(db *gorm.DB) error {
	if err := backfill4(db); err != nil {
		return err
	}
	if err := backfill5(db); err != nil {
		return err
	}
	if err := backfill6(db); err != nil {
		return err
	}
	if err := backfill7(db); err != nil {
		return err
	}
	return nil
}

func migration2(db *gorm.DB) error {
	if err := backfill8(db); err != nil {
		return err
	}
	if err := backfill9(db); err != nil {
		return err
	}
	if err := backfill10(db); err != nil {
		return err
	}
	if err := backfill11(db); err != nil {
		return err
	}
	return nil
}

func migration3(db *gorm.DB) error {
	if err := backfill12(db); err != nil {
		return err
	}
	if err := backfill13(db); err != nil {
		return err
	}
	if err := backfill14(db); err != nil {
		return err
	}
	if err := backfill15(db); err != nil {
		return err
	}
	return nil
}
