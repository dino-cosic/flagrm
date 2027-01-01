package com.example.shop;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class BannerService {
    @Value("${features.new-checkout:false}")
    private boolean newCheckout;

    public String banner() {
        return newCheckout ? "Try the new checkout" : "Welcome";
    }
}
