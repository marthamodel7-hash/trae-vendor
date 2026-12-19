import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Hostinger build servers block Turbopack's helper process port, so run its
  // plugin runtime in worker threads instead (see Hostinger's Next.js 16 guide).
  experimental: {
    turbopackPluginRuntimeStrategy: "workerThreads",
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
