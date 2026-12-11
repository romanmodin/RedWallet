const path = require("path");
const base = require("../../../metro.config");
module.exports = {
  ...base,
  projectRoot: path.resolve(__dirname, "../../.."),
  resolver: {
    ...base.resolver,
    resolveRequest(context, name, platform) {
      if (name === "electrum-client")
        return { type: "sourceFile", filePath: require.resolve("./client.js") };
      if (
        name === "./separation-http" &&
        context.originModulePath ===
          require.resolve("../../../class/xbt/separation-service.ts")
      )
        return {
          type: "sourceFile",
          filePath: require.resolve("./network.js"),
        };
      return base.resolver.resolveRequest(context, name, platform);
    },
  },
};
