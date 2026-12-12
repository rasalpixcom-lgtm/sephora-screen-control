"use client";

import { ThemeProvider as NextThemesProvider } from "next-themes";

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // Apply the saved theme before first paint. During a client render the script is inert.
  const scriptType = typeof window === "undefined" ? "text/javascript" : "text/plain";
  return <NextThemesProvider
    attribute="class"
    defaultTheme="system"
    enableSystem
    storageKey="sephora-screen-theme"
    disableTransitionOnChange
    scriptProps={{ type: scriptType }}
  >{children}</NextThemesProvider>;
}
