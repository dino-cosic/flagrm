const { OpenFeature } = require("@openfeature/server-sdk");

/** Whether a flag is on for this service. */
const isEnabled = (flag) => OpenFeature.getClient().getBooleanValue(flag, false);

module.exports = { isEnabled };
