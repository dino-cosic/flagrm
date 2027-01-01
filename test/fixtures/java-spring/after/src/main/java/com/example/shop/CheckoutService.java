package com.example.shop;

import org.springframework.stereotype.Service;

@Service
public class CheckoutService {
    private final CheckoutFlags flags;

    public CheckoutService(CheckoutFlags flags) {
        this.flags = flags;
    }

    public String checkout(int amount) {
        return "new:" + amount;
    }

    public String theme() {
        return flags.isDarkMode() ? "dark" : "light";
    }
}
