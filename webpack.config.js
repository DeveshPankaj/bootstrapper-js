const path = require("path");
const HtmlWebpackPlugin = require("html-webpack-plugin");
const { execFileSync } = require("child_process");

// Keeps the hashes in docs/public/mount/meta.json (boot-time vfs sync) and
// docs/registry.json (App Manager install integrity) in step with the files they
// describe, so a build can never ship stale ones. First it rebuilds the one helper script,
// docs/public/downloads/wos-proxy/wos-proxy.mjs, from the apps' own (scripts/build-wos-proxy.mjs).
// Runs before a build and before the dev server's first compile.
class ManifestHashesPlugin {
  apply(compiler) {
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      for (const script of ["scripts/build-wos-proxy.mjs", "scripts/gen-meta-manifest.mjs", "scripts/gen-registry-integrity.mjs"]) {
        execFileSync(process.execPath, [path.join(__dirname, script)], { stdio: "inherit" });
      }
    };
    compiler.hooks.beforeRun.tap("ManifestHashesPlugin", run);
    compiler.hooks.watchRun.tap("ManifestHashesPlugin", run);
  }
}

// The UI library. Only the kernel bundle (remote) carries it: it registers it as the
// 'React' and 'ReactDOM' services, and every other bundle and every vfs app uses that
// one copy (see `shared` below). To run on Preact instead: `pnpm add preact`, then
// build with `npx webpack --env ui=preact` (or change the default here).
const UI_LIBRARIES = {
  react: {},
  preact: {
    react$: "preact/compat",
    "react-dom$": "preact/compat",
    "react-dom/client$": "preact/compat/client",
  },
};

// `npx webpack` builds what GitHub Pages serves from docs/: production mode
// (minified, production React). `pnpm start` (webpack serve) stays in
// development mode. `--mode` on the command line still overrides both.
module.exports = (env = {}, argv = {}) => {
  const mode = argv.mode || (env.WEBPACK_SERVE ? "development" : "production");
  const ui = env.ui || "react";
  if (!UI_LIBRARIES[ui]) throw new Error(`Unknown --env ui=${ui} (one of: ${Object.keys(UI_LIBRARIES).join(", ")})`);

  /** @returns {import('webpack').Configuration} */
  const base = (name, entry, alias) => ({
    name,
    mode,
    // No source maps: they were ~20 MB of docs/ and GitHub Pages served them to anyone.
    // The development build (pnpm start) keeps cheap ones for debugging.
    devtool: mode === "development" ? "eval-cheap-module-source-map" : false,
    entry,
    output: {
      filename: "[name].bundle.js",
      path: path.resolve(__dirname, "docs"),
      // Bundles that share a window must not share a chunk-loading global.
      uniqueName: `wos-${name}`,
    },
    module: {
      rules: [{ test: /\.tsx?$/, use: "ts-loader", exclude: /node_modules/ }],
    },
    resolve: {
      extensions: [".tsx", ".ts", ".js", ".json"],
      alias: {
        "@shared": path.resolve(__dirname, "src/shared/"),
        "@layout": path.resolve(__dirname, "src/core/layout/"),
        "@modules": path.resolve(__dirname, "src/modules"),
        ...alias,
      },
    },
    // Minify JS only. index.html stays as written: it is tiny, and its CSP <meta> is
    // reviewed by eye and checked by testing/scripts/security (KRN-11).
    optimization: { minimize: mode === "production" ? { html: false } : false },
  });

  // The kernel: the page's own loader, the service worker and the remote bundle (Platform,
  // Host, window loading). Babel standalone is split into babel.bundle.js: it is ~2.7 MB and
  // changes only when Babel does, so a kernel deploy no longer makes browsers download it
  // again (GitHub Pages revalidates it by ETag). src/index.ts loads both files.
  const kernel = {
    ...base("kernel", {
      bootstrapper: "./src/index.ts",
      remote: "./src/remote.ts",
      sw: "./src/sw.ts",
    }, UI_LIBRARIES[ui]),
    performance: { maxAssetSize: 3 * 1024 * 1024, maxEntrypointSize: 3.5 * 1024 * 1024 },
    devServer: {
      webSocketServer: false,
      client: false,
      static: { directory: path.join(__dirname, "docs") },
      compress: true,
      allowedHosts: ["all"],
      https: false,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH, OPTIONS",
        "Access-Control-Allow-Headers": "X-Requested-With, content-type, Authorization",
      },
    },
    plugins: [
      new ManifestHashesPlugin(),
      new HtmlWebpackPlugin({
        filename: "index.html", // Generates index.html inside the docs folder
        template: "/docs/public/index.html",
        minify: false,
        chunks: ["bootstrapper"],
      }),
    ],
  };
  kernel.optimization = {
    ...kernel.optimization,
    splitChunks: {
      cacheGroups: {
        babel: {
          test: /[\\/]src[\\/]shared[\\/]babel\.js$/,
          name: "babel",
          chunks: "all",
          enforce: true,
        },
      },
    },
  };

  // The shell and app bundles. Each runs in its own hidden frame whose `window.platform` is
  // set before the bundle loads, and takes React from the kernel through the shims.
  const shared = {
    ...base("apps", {
      layout: "./src/core/layout/",
      iframe: "./src/core/iframe/",
      notepad: "./src/apps/notepad/",
      "xml-parser": "./src/apps/xml-parser/",
      modules: "./src/modules/",
    }, {
      react$: path.resolve(__dirname, "src/shared/react-shim.js"),
      "react-dom$": path.resolve(__dirname, "src/shared/react-dom-shim.js"),
      "react-dom/client$": path.resolve(__dirname, "src/shared/react-dom-shim.js"),
    }),
    performance: { maxAssetSize: 1.5 * 1024 * 1024, maxEntrypointSize: 1.5 * 1024 * 1024 },
  };

  return [kernel, shared];
};
