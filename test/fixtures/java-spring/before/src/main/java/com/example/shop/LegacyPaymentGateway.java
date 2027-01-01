package com.example.shop;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(prefix = "features", name = "new-checkout", havingValue = "false")
public class LegacyPaymentGateway implements PaymentGateway {
    @Override
    public String name() {
        return "legacy";
    }
}
