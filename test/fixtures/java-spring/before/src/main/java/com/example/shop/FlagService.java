package com.example.shop;

import org.springframework.stereotype.Service;

@Service
public class FlagService implements CheckoutFlags {
    private final FeatureClient features;

    public FlagService(FeatureClient features) {
        this.features = features;
    }

    @Override
    public boolean isNewCheckout() {
        return features.isEnabled(FeatureKeys.NEW_CHECKOUT);
    }

    @Override
    public boolean isDarkMode() {
        return features.isEnabled(FeatureKeys.DARK_MODE);
    }
}
