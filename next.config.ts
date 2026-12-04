import type { NextConfig } from "next";
import { validateProductionConfig } from "./src/lib/security-config";

validateProductionConfig();

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // The production runtime artifact is read-only. Next 15.5.29 uses this
  // switch for both incremental and image optimizer disk writes.
  experimental: { isrFlushToDisk: false },
};

export default nextConfig;
