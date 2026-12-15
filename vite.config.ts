import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
  plugins: [
    cloudflare(
      command === "serve"
        ? {
            config: (config) => ({
              vars: {
                ...config.vars,
                LOCAL_WAE_EMULATOR: "true",
              },
            }),
          }
        : undefined,
    ),
    react(),
    tailwindcss(),
  ],
  build: {
    outDir: "dist",
  },
}));
