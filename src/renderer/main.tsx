import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";

import { ToastProvider } from "./components/ui.js";
import { AddSongsProvider } from "./lib/add-songs.js";
import { queryClient, router } from "./router.js";
import "./styles.css";

const container = document.getElementById("root");
if (!container) throw new Error("Root element #root not found");

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AddSongsProvider>
          <RouterProvider router={router} />
        </AddSongsProvider>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
