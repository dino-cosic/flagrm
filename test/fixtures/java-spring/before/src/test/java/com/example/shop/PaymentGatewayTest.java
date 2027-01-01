package com.example.shop;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

class PaymentGatewayTest {
    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withUserConfiguration(NewPaymentGateway.class, LegacyPaymentGateway.class);

    @Test
    void usesTheNewGatewayWhenOn() {
        runner.withPropertyValues("features.new-checkout=true")
                .run(context -> assertEquals("new", context.getBean(PaymentGateway.class).name()));
    }

    @Test
    void usesTheLegacyGatewayWhenOff() {
        runner.withPropertyValues("features.new-checkout=false")
                .run(context -> assertEquals("legacy", context.getBean(PaymentGateway.class).name()));
    }
}
