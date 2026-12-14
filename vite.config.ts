import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Vite copies everything under public/ into dist/ verbatim — including
// public/.well-known/farcaster.json (served at /.well-known/farcaster.json)
// and public/assets/embed.webp (served at /assets/embed.webp).
export default defineConfig({
  plugins: [react(), tailwindcss()],
});
