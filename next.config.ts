import type { NextConfig } from "next";

/**
 * Dopalytics is a separate proof-of-concept app (its own Vercel project) built
 * on a frozen snapshot of this league's data. It is served from this domain at
 * /dopalytics; it sets basePath "/dopalytics" itself, so paths pass through
 * unchanged. Unlisted: not linked from the site, and it sends noindex headers.
 */
const DOPALYTICS = "https://dopalytics.vercel.app";

const nextConfig: NextConfig = {
  async rewrites() {
    return {
      beforeFiles: [
        { source: "/dopalytics", destination: `${DOPALYTICS}/dopalytics` },
        { source: "/dopalytics/:path*", destination: `${DOPALYTICS}/dopalytics/:path*` },
      ],
    };
  },
};

export default nextConfig;
