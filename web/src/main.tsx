import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { toast } from "./toast";
import "./styles.css";

// Apply the last known theme before first paint to avoid a flash.
document.documentElement.dataset.theme = localStorage.getItem("rsslistener-theme") ?? "system";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", async () => {
    try {
      // Only an update (not the first install) should offer a reload.
      const hadController = !!navigator.serviceWorker.controller;
      const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      reg.addEventListener("updatefound", () => {
        const next = reg.installing;
        next?.addEventListener("statechange", () => {
          // A new version took over while this page was open: offer a reload.
          if (next.state === "activated" && hadController) {
            toast("RSSListener was updated.", { action: { label: "Reload", run: () => location.reload() }, ms: 15000 });
          }
        });
      });
    } catch {
      /* the app works without a service worker */
    }
  });
}
