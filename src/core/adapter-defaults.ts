/**
 * The flag evaluation methods and gate attributes each adapter uses when a
 * project doesn't set its own. Data only, so `config.ts` can import it
 * without loading the adapters.
 */

import type { AdapterId } from "./config.js";

export const DEFAULT_FRONTEND_METHODS = ["isEnabled", "isFeatureEnabled", "hasFeature", "getFlag", "isOn"];

export const DEFAULT_BACKEND_METHODS = [
  "IsEnabledAsync",
  "IsEnabled",
  "IsFeatureEnabled",
  "BoolVariation",
  "GetFeatureFlag",
  "GetValue<bool>",
];

export const DEFAULT_BACKEND_ATTRIBUTES = ["FeatureGate", "Feature"];

export const ADAPTER_DEFAULTS: Record<AdapterId, { methods: string[]; attributes: string[] }> = {
  angular: { methods: DEFAULT_FRONTEND_METHODS, attributes: [] },
  dotnet: { methods: DEFAULT_BACKEND_METHODS, attributes: DEFAULT_BACKEND_ATTRIBUTES },
  typescript: {
    methods: [
      "isEnabled",
      "isFeatureEnabled",
      "hasFeature",
      "getFlag",
      "isOn",
      "variation",
      "boolVariation",
      "getBooleanValue",
      "useFlag",
      "useFlags",
      "useFeature",
      "useFeatureIsOn",
      "useFeatureFlagEnabled",
      "useBooleanFlagValue",
      "useBooleanFlagDetails",
      "useBoolVariation",
    ],
    attributes: [],
  },
  go: {
    methods: ["IsEnabled", "IsFeatureEnabled", "BoolVariation", "BoolVariationCtx", "BooleanValue", "IsOn"],
    attributes: [],
  },
  java: {
    methods: ["isEnabled", "isFeatureEnabled", "boolVariation", "getBooleanValue", "isActive", "isOn"],
    attributes: ["ConditionalOnProperty", "ConditionalOnBooleanProperty"],
  },
  python: {
    methods: [
      "is_enabled",
      "is_feature_enabled",
      "feature_enabled",
      "variation",
      "bool_variation",
      "get_boolean_value",
      "flag_is_active",
      "switch_is_active",
      "is_on",
    ],
    attributes: [],
  },
  generic: {
    methods: [...new Set([...DEFAULT_FRONTEND_METHODS, ...DEFAULT_BACKEND_METHODS])],
    attributes: DEFAULT_BACKEND_ATTRIBUTES,
  },
};
