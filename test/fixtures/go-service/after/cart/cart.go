// Package cart places orders.
package cart

import (
	"context"
	"fmt"

	"example.com/shop/flags"
)

// Config is read once, when the service starts.
type Config struct {
	DarkMode bool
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
			DarkMode: client.IsEnabled(flags.DarkMode),
		},
	}
}

// PlaceOrder places an order.
func (s *Service) PlaceOrder(total int) string {
	return placeOrderV2(total)
}

// Quote prices an order.
func (s *Service) Quote(_ context.Context, total int) (int, error) {
	return total, nil
}

// Banner names the checkout to the user.
func (s *Service) Banner() string {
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
