package cart

import (
	"testing"

	"example.com/shop/flags"
)

func TestPlaceOrder(t *testing.T) {
	tests := []struct {
		name string
		want string
	}{
		{name: "on", want: "v2:5"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s := NewService(flags.Static{})
			if got := s.PlaceOrder(5); got != tt.want {
				t.Fatalf("PlaceOrder = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestTheme(t *testing.T) {
	s := NewService(flags.Static{flags.DarkMode: true})
	if got := s.Theme(); got != "dark" {
		t.Fatalf("Theme = %q", got)
	}
}
