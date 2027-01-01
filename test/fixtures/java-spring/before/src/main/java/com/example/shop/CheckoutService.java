package com.example.shop;

import org.springframework.stereotype.Service;

@Service
public class CheckoutService {
    private final CheckoutFlags flags;

    public CheckoutService(CheckoutFlags flags) {
        this.flags = flags;
    }

    public String checkout(int amount) {
        if (flags.isNewCheckout()) {
            return "new:" + amount;
        }
        return legacyCheckout(amount);
    }

    public String theme() {
        return flags.isDarkMode() ? "dark" : "light";
    }

    private String legacyCheckout(int amount) {
        return "legacy:" + amount;
    }
}
