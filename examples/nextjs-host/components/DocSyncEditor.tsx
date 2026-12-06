"use client";

import {useEffect} from "react";
import {registerDocSyncWidget} from "@barocss/doc-sync-widget";

export interface DocSyncEditorProps {
    roomId: string;
    actor?: string;
    serverUrl?: string;
    authEndpoint?: string;
    theme?: "light" | "dark" | "auto";
    features?: string;
}

export function DocSyncEditor({
    roomId,
    actor = "nextjs-user",
    serverUrl = process.env.NEXT_PUBLIC_DOC_SYNC_SERVER_URL ?? "http://localhost:8080",
    authEndpoint = "/api/docsync-token",
    theme = "auto",
    features = "presence,threads,proposals",
}: DocSyncEditorProps) {
    useEffect(() => {
        registerDocSyncWidget();
    }, []);

    return (
        <doc-sync-editor
            key={`${roomId}:${actor}:${theme}`}
            server-url={serverUrl}
            room-id={roomId}
            auth-endpoint={authEndpoint}
            actor={actor}
            theme={theme}
            features={features}
        />
    );
}
