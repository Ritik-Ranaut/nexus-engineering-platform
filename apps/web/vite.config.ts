import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:4000",
        changeOrigin: true,
        timeout: 660_000,
        proxyTimeout: 660_000
      },
      "/socket.io": {
        target: "http://localhost:4000",
        changeOrigin: true,
        ws: true
      }
    }
  }
});
