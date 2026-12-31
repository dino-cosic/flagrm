package com.example.shop;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

class PaymentGatewayTest {
    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withUserConfiguration(NewPaymentGateway.class);

    @Test
    void usesTheNewGateway() {
        runner.run(context -> assertEquals("new", context.getBean(PaymentGateway.class).name()));
    }
}
