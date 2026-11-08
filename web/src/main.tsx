import React from "react";
import ReactDOM from "react-dom/client";
// Card-like type: Faustina ~ Beleren (card titles), Spectral ~ MPlantin (rules text). Both OFL, bundled.
// styles.css prefers the real Beleren / MPlantin when they are installed on the user's machine.
import "@fontsource-variable/faustina/wght.css";
import "@fontsource-variable/faustina/wght-italic.css";
import "@fontsource/spectral/400.css";
import "@fontsource/spectral/400-italic.css";
import "@fontsource/spectral/600.css";
import "@fontsource-variable/inter";
import "mana-font/css/mana.min.css";
import App from "./App";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
