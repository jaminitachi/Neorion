package service

import (
	"errors"
	"strconv"

	"example.org/twoengines/internal/database"
)

var defaultValueMap = map[string]string{
	"panelDomain":         "",
	"feedEnable":          "true",
	"feedPath":            "/feed/",
	"feedJsonPath":        "/json/",
	"feedJsonEnable":      "false",
	"feedDomain":          "",
	"feedRateLimitEnable": "false",
	"feedTitle":           "Feed",
	"feedUpdates":         "12",
	"feedShowInfo":        "false",
}

const DefaultTrustedProxyCIDRs = "127.0.0.1/32"

type setting struct{ Key, Value string }

type SettingService struct{ generation int }

func (s *SettingService) getSetting(key string) (*setting, error) {
	if s.generation != database.Generation {
		s.generation = database.Generation
	}
	db := database.DB
	row := &setting{}
	if err := db.Where("key = ?", key).First(row).Error; err != nil {
		return nil, err
	}
	return row, nil
}

func (s *SettingService) getString(key string) (string, error) {
	setting, err := s.getSetting(key)
	if database.IsNotFound(err) {
		value, ok := defaultValueMap[key]
		if !ok {
			return "", errors.New("unknown setting " + key)
		}
		return value, nil
	} else if err != nil {
		return "", err
	}
	return setting.Value, nil
}

func (s *SettingService) getBool(key string) (bool, error) {
	str, err := s.getString(key)
	if err != nil {
		return false, err
	}
	return strconv.ParseBool(str)
}

func (s *SettingService) getInt(key string) (int, error) {
	str, err := s.getString(key)
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(str)
}

func (s *SettingService) GetPanelDomain() (string, error)  { return s.getString("panelDomain") }
func (s *SettingService) GetFeedEnable() (bool, error)     { return s.getBool("feedEnable") }
func (s *SettingService) GetFeedPath() (string, error)     { return s.getString("feedPath") }
func (s *SettingService) GetFeedJsonPath() (string, error) { return s.getString("feedJsonPath") }
func (s *SettingService) GetFeedJsonEnable() (bool, error) { return s.getBool("feedJsonEnable") }
func (s *SettingService) GetFeedDomain() (string, error)   { return s.getString("feedDomain") }
func (s *SettingService) GetFeedRateLimitEnable() (bool, error) {
	return s.getBool("feedRateLimitEnable")
}
func (s *SettingService) GetFeedTitle() (string, error)  { return s.getString("feedTitle") }
func (s *SettingService) GetFeedUpdates() (int, error)   { return s.getInt("feedUpdates") }
func (s *SettingService) GetFeedShowInfo() (bool, error) { return s.getBool("feedShowInfo") }

func BeginDatabaseWork() func() { return func() {} }
