import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/theme.css";
import "./styles/office.css";
import { App } from "./App";
import { installThemeSync, restoreDesktopModes } from "./store/uiPrefs";

installThemeSync();
void restoreDesktopModes();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
