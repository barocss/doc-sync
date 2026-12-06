<script setup lang="ts">
import {onMounted} from "vue";
import {registerDocSyncWidget} from "@barocss/doc-sync-widget";

withDefaults(
    defineProps<{
        roomId: string;
        actor?: string;
        serverUrl?: string;
        authEndpoint?: string;
        theme?: "light" | "dark" | "auto";
        features?: string;
    }>(),
    {
        actor: "vue-user",
        serverUrl: import.meta.env.VITE_DOC_SYNC_SERVER_URL ?? "http://localhost:8080",
        authEndpoint: "/api/docsync-token",
        theme: "auto",
        features: "presence,threads,proposals",
    },
);

onMounted(() => {
    registerDocSyncWidget();
});
</script>

<template>
    <doc-sync-editor
        :key="`${roomId}:${actor}:${theme}`"
        :server-url="serverUrl"
        :room-id="roomId"
        :auth-endpoint="authEndpoint"
        :actor="actor"
        :theme="theme"
        :features="features"
    />
</template>
