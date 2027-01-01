package com.example.shop;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(prefix = "features", name = "new-checkout", havingValue = "true")
public class NewPaymentGateway implements PaymentGateway {
    @Override
    public String name() {
        return "new";
    }
}
