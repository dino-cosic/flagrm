package com.example.shop;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class CheckoutServiceTest {
    private static CheckoutService service() {
        return new CheckoutService(new FlagService(key -> false));
    }

    @Test
    void usesTheNewCheckout() {
        assertEquals("new:100", service().checkout(100));
    }

    @ParameterizedTest
    @ValueSource(booleans = {true})
    void keepsTheAmount(boolean newCheckout) {
        String receipt = service().checkout(5);
        assertEquals("5", receipt.substring(receipt.indexOf(':') + 1));
    }

    @Test
    void isLightWithoutDarkMode() {
        assertEquals("light", service().theme());
    }
}
