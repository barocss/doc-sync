<script setup lang="ts">
import {ref} from "vue";
import DocSyncEditor from "./components/DocSyncEditor.vue";

const roomId = ref("contract-1");
const actor = ref("carol");
</script>

<template>
    <main style="max-width: 960px; margin: 32px auto; padding: 0 20px; font-family: system-ui, sans-serif">
        <header style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px">
            <h1 style="margin: 0; font-size: 20px">DocSync × Vue 3 (Vite)</h1>
            <div style="display: flex; gap: 8px">
                <input v-model="roomId" placeholder="Room ID" />
                <input v-model="actor" placeholder="Actor" />
            </div>
        </header>
        <DocSyncEditor :room-id="roomId" :actor="actor" />
    </main>
</template>
