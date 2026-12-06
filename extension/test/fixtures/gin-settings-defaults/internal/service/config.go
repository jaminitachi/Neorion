package service

import (
	"errors"
	"strconv"
)

var ErrNotFound = errors.New("not found")

var settingDefaults = map[string]string{
	"allowedHost":   "",
	"exportEnabled": "false",
	"auditEnabled":  "true",
}

type ConfigService struct{ values map[string]string }

func (s *ConfigService) store(key string) (string, error) {
	v, ok := s.values[key]
	if !ok {
		return "", ErrNotFound
	}
	return v, nil
}

func (s *ConfigService) getString(key string) (string, error) {
	v, err := s.store(key)
	if errors.Is(err, ErrNotFound) {
		return settingDefaults[key], nil
	}
	return v, err
}

func (s *ConfigService) getBool(key string) (bool, error) {
	v, err := s.getString(key)
	if err != nil {
		return false, err
	}
	return strconv.ParseBool(v)
}

func (s *ConfigService) GetAllowedHost() (string, error) { return s.getString("allowedHost") }
func (s *ConfigService) GetExportEnabled() (bool, error) { return s.getBool("exportEnabled") }
func (s *ConfigService) GetAuditEnabled() (bool, error)  { return s.getBool("auditEnabled") }
