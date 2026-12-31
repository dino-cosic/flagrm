package com.example.shop;

import org.springframework.stereotype.Component;

@Component
public class BannerService {
    public String banner() {
        return "Try the new checkout";
    }
}
