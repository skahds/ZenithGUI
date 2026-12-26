import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { isMobileMode } from "./mobile/remoteClient";

const DesktopApp = lazy(() => import("./App"));
const MobileApp = lazy(() => import("./mobile/MobileApp"));

const mobile = isMobileMode();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Suspense fallback={<div style={{ padding: 24, color: "#cfcfc2" }}>Loading ZenithGUI…</div>}>
      {mobile ? <MobileApp /> : <DesktopApp />}
    </Suspense>
  </StrictMode>
);
