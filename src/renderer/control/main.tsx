import { createRoot } from "react-dom/client";
import "../stage/stage.css";
import "./styles.css";
import { startApp } from "./actions.ts";
import { App } from "./App.tsx";

// Files dropped outside a drop area must not replace the page.
for (const type of ["dragover", "drop"]) addEventListener(type, (event) => event.preventDefault());

createRoot(document.getElementById("root")!).render(<App />);
void startApp();
