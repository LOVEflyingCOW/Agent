import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const apiPort = Number(process.env.TANDEM_DEV_API_PORT || 8787);
const proxyPort =
  Number.isInteger(apiPort) && apiPort > 0 && apiPort <= 65_535
    ? apiPort
    : 8787;

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": `http://127.0.0.1:${proxyPort}`,
    },
  },
});
