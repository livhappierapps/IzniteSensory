const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// Dual-SDK monorepo isolation: keep the SDK 54 legacy app pinned to its own
// react-native (0.81.x) instead of falling back to the pnpm-hoisted SDK 58 copy.
const legacyRnRoot = path.resolve(__dirname, "node_modules/react-native");
const defaultResolveRequest = config.resolver.resolveRequest;

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "react-native" || moduleName.startsWith("react-native/")) {
    const redirected =
      moduleName === "react-native"
        ? legacyRnRoot
        : path.join(legacyRnRoot, moduleName.slice("react-native/".length));
    return context.resolveRequest(context, redirected, platform);
  }
  if (defaultResolveRequest) {
    return defaultResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
