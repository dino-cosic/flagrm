// Package flags evaluates feature flags.
package flags

import "context"

// Feature flag keys.
const (
	NewCheckout = "new-checkout"
	DarkMode    = "dark-mode"
)

// Client evaluates feature flags.
type Client interface {
	IsEnabled(key string) bool
	BooleanValue(ctx context.Context, key string, fallback bool) (bool, error)
}

// Static is a Client backed by a fixed map, for tests and local runs.
type Static map[string]bool

// IsEnabled reports whether the flag is on.
func (s Static) IsEnabled(key string) bool { return s[key] }

// BooleanValue returns the flag's value, or the fallback for an unknown flag.
func (s Static) BooleanValue(_ context.Context, key string, fallback bool) (bool, error) {
	if value, ok := s[key]; ok {
		return value, nil
	}
	return fallback, nil
}
