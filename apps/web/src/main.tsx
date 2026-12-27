import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

import { Root } from "./App.tsx";
// styles.css owns the design tokens and the existing hand-written components;
// tailwind.css re-exports those tokens as Tailwind theme values, so it must
// come after.
import "driver.js/dist/driver.css";
import "./styles.css";
import "./components/onboarding/guide.css";
import "./views/settings/system-settings.css";
import "./tailwind.css";
import "@xterm/xterm/css/xterm.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <Root />
    </BrowserRouter>
  </React.StrictMode>,
);
