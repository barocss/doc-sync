"use client";

import {useState} from "react";
import {DocSyncEditor} from "../components/DocSyncEditor";

const DEMO_ROOMS = ["contract-1", "product-spec", "incident-postmortem"];

export default function HomePage() {
    const [roomId, setRoomId] = useState(DEMO_ROOMS[0]);
    const [actor, setActor] = useState("alice");
    const [theme, setTheme] = useState<"light" | "dark" | "auto">("light");

    return (
        <main style={{maxWidth: 960, margin: "32px auto", padding: "0 20px", fontFamily: "system-ui, sans-serif"}}>
            <header style={{display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 16}}>
                <div>
                    <h1 style={{margin: 0, fontSize: 20}}>DocSync × Next.js App Router</h1>
                    <p style={{margin: "4px 0 0", fontSize: 13, color: "#64748b"}}>
                        Room JWT minted via <code>/api/docsync-token</code> → Shadow DOM <code>&lt;doc-sync-editor&gt;</code>
                    </p>
                </div>
                <div style={{display: "flex", gap: 8, alignItems: "center"}}>
                    <select value={roomId} onChange={e => setRoomId(e.target.value)}>
                        {DEMO_ROOMS.map(id => (
                            <option key={id} value={id}>{id}</option>
                        ))}
                    </select>
                    <input
                        value={actor}
                        onChange={e => setActor(e.target.value)}
                        placeholder="Actor name"
                        style={{width: 120, padding: "4px 8px"}}
                    />
                    <select value={theme} onChange={e => setTheme(e.target.value as "light" | "dark" | "auto")}>
                        <option value="light">Light</option>
                        <option value="dark">Dark</option>
                        <option value="auto">Auto</option>
                    </select>
                </div>
            </header>

            <DocSyncEditor roomId={roomId} actor={actor} theme={theme} />
        </main>
    );
}
