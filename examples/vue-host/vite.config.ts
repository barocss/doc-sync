import {defineConfig} from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
    plugins: [
        vue({
            template: {
                compilerOptions: {
                    isCustomElement: tag => tag === "doc-sync-editor",
                },
            },
        }),
    ],
    server: {
        proxy: {
            "/api/docsync-token": "http://localhost:4011",
        },
    },
});
