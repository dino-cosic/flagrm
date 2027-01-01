package com.example.shop;

import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

@Component
public class EnvironmentFeatureClient implements FeatureClient {
    private final Environment environment;

    public EnvironmentFeatureClient(Environment environment) {
        this.environment = environment;
    }

    @Override
    public boolean isEnabled(String key) {
        return environment.getProperty(key, Boolean.class, false);
    }
}
