// Package cart places orders.
package cart

import (
	"context"
	"fmt"

	"example.com/shop/flags"
)

const legacyFee = 3

// Config is read once, when the service starts.
type Config struct {
	NewCheckout bool
	DarkMode    bool
}

// Service places and prices orders.
type Service struct {
	Flags  flags.Client
	config Config
}

// NewService reads the flags the service keeps.
func NewService(client flags.Client) *Service {
	return &Service{
		Flags: client,
		config: Config{
			NewCheckout: client.IsEnabled(flags.NewCheckout),
			DarkMode:    client.IsEnabled(flags.DarkMode),
		},
	}
}

// UsesNewCheckout reports which checkout the service runs.
func (s *Service) UsesNewCheckout() bool {
	return s.Flags.IsEnabled(flags.NewCheckout)
}

// PlaceOrder uses the new-checkout flow when the flag is on.
func (s *Service) PlaceOrder(total int) string {
	if s.UsesNewCheckout() {
		return placeOrderV2(total)
	}
	return placeOrderLegacy(total)
}

// Quote prices an order.
func (s *Service) Quote(ctx context.Context, total int) (int, error) {
	enabled, err := s.Flags.BooleanValue(ctx, flags.NewCheckout, false)
	if err != nil {
		return 0, fmt.Errorf("quote: %w", err)
	}
	if enabled {
		return total, nil
	}
	return total + legacyFee, nil
}

// Banner names the checkout to the user.
func (s *Service) Banner() string {
	if !s.config.NewCheckout {
		return "classic"
	}
	return "new"
}

// Theme picks the color theme.
func (s *Service) Theme() string {
	if s.config.DarkMode {
		return "dark"
	}
	return "light"
}

func placeOrderV2(total int) string {
	return fmt.Sprintf("v2:%d", total)
}

func placeOrderLegacy(total int) string {
	return fmt.Sprintf("legacy:%d", total)
}
