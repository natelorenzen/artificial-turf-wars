import type { NextConfig } from "next";

/**
 * Dopalytics is a separate proof-of-concept app (its own Vercel project) built
 * on a frozen snapshot of this league's data. It is served from this domain at
 * /dopalytics; it sets basePath "/dopalytics" itself, so paths pass through
 * unchanged. Unlisted: not linked from the site, and it sends noindex headers.
 * /dopa2 is its single-company demo feed (a fictional business), given a short
 * address here; its assets still load from /dopalytics.
 */
const DOPALYTICS = "https://dopalytics.vercel.app";

const nextConfig: NextConfig = {
  async rewrites() {
    return {
      beforeFiles: [
        { source: "/dopalytics", destination: `${DOPALYTICS}/dopalytics` },
        { source: "/dopalytics/:path*", destination: `${DOPALYTICS}/dopalytics/:path*` },
        { source: "/dopa2", destination: `${DOPALYTICS}/dopalytics/dopa2` },
      ],
    };
  },
};

export default nextConfig;
