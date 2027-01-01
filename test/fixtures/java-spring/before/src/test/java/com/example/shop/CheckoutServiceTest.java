package com.example.shop;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class CheckoutServiceTest {
    private static CheckoutService service(boolean newCheckout) {
        return new CheckoutService(new FlagService(
                key -> FeatureKeys.NEW_CHECKOUT.equals(key) && newCheckout));
    }

    @Test
    void usesTheNewCheckoutWhenOn() {
        assertEquals("new:100", service(true).checkout(100));
    }

    @Test
    void usesTheLegacyCheckoutWhenOff() {
        assertEquals("legacy:100", service(false).checkout(100));
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void keepsTheAmount(boolean newCheckout) {
        String receipt = service(newCheckout).checkout(5);
        assertEquals("5", receipt.substring(receipt.indexOf(':') + 1));
    }

    @Test
    void isLightWithoutDarkMode() {
        assertEquals("light", service(true).theme());
    }
}
