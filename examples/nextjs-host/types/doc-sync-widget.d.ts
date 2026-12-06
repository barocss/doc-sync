import type {DetailedHTMLProps, HTMLAttributes} from "react";

export interface DocSyncEditorAttributes extends DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> {
    "server-url"?: string;
    "room-id": string;
    "auth-endpoint"?: string;
    actor?: string;
    theme?: "light" | "dark" | "auto";
    features?: string;
}

declare module "react" {
    namespace JSX {
        interface IntrinsicElements {
            "doc-sync-editor": DocSyncEditorAttributes;
        }
    }
}
