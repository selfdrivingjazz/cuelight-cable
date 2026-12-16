import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { readGuideSession, ViewerSource, type GuideSession } from "./cuelightApp";
import { RuntimeProvider, router } from "./routes";
import { Thumbnail } from "./skins/Thumbnail";
import "./styles.css";

// Only the viewer serves the guide entry at the origin root.
const viewer = location.pathname === "/" ? new ViewerSource() : undefined;
let session: GuideSession | undefined;
let linkError: string | undefined;
try {
  if (!viewer) session = readGuideSession(window.location, window.history);
} catch (error) {
  linkError = error instanceof Error ? error.message : "This guide link is invalid.";
}

createRoot(document.getElementById("root")!).render(<StrictMode>{new URLSearchParams(location.search).has("thumbnail")
  ? <Thumbnail />
  : <RuntimeProvider session={session} source={viewer} linkError={linkError}><RouterProvider router={router} /></RuntimeProvider>}
</StrictMode>);
