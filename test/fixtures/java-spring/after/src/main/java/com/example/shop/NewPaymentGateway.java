package com.example.shop;

import org.springframework.stereotype.Component;

@Component
public class NewPaymentGateway implements PaymentGateway {
    @Override
    public String name() {
        return "new";
    }
}
