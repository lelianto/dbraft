import "@fontsource-variable/mona-sans";
import "@fontsource/ibm-plex-mono/400.css";
import "./globals.css";
import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "DBRaft Dashboard",
  description: "Manage DBRaft backup workers and recovery.",
};

const restorePreferences = `
try {
  const theme = localStorage.getItem("dbraft-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  if (localStorage.getItem("dbraft-sidebar") === "collapsed") document.documentElement.dataset.sidebar = "collapsed";
} catch {}
`;

export default function Layout({children}: {children: ReactNode}) {
  return <html lang="en" suppressHydrationWarning>
    <head><script dangerouslySetInnerHTML={{__html: restorePreferences}}/></head>
    <body>{children}</body>
  </html>;
}
