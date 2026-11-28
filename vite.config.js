import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  base: "./",
  plugins: [
    VitePWA({
      manifest: false,
      injectRegister: false,
      registerType: "prompt",
      workbox: {
        globPatterns: ["**/*.{html,css,js,png,webmanifest}"],
        navigateFallback: "index.html",
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/(fonts\.googleapis\.com|fonts\.gstatic\.com)\//,
            handler: "StaleWhileRevalidate",
            options: {
              cacheName: "jra100-google-fonts",
              cacheableResponse: { statuses: [0, 200] },
              expiration: { maxEntries: 24, maxAgeSeconds: 60 * 60 * 24 * 30 },
            },
          },
          // Workbox leaves all unmatched requests to the browser, including Gemini POSTs.
        ],
      },
    }),
  ],
});
