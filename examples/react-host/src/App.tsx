import {useState} from "react";
import {DocSyncEditor} from "./DocSyncEditor";

export function App() {
    const [roomId, setRoomId] = useState("contract-1");
    const [actor, setActor] = useState("bob");

    return (
        <main style={{maxWidth: 960, margin: "32px auto", padding: "0 20px", fontFamily: "system-ui, sans-serif"}}>
            <header style={{display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16}}>
                <h1 style={{margin: 0, fontSize: 20}}>DocSync × React (Vite)</h1>
                <div style={{display: "flex", gap: 8}}>
                    <input value={roomId} onChange={e => setRoomId(e.target.value)} placeholder="Room ID" />
                    <input value={actor} onChange={e => setActor(e.target.value)} placeholder="Actor" />
                </div>
            </header>
            <DocSyncEditor roomId={roomId} actor={actor} />
        </main>
    );
}
