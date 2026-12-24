// Browser entry point.
//
// No <StrictMode>: in development it mounts components twice, which would open,
// close and reopen the agent WebSocket on every load. The close is ignored
// (connection.ts), but one socket per page is easier to follow in DevTools.
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(<App />);
