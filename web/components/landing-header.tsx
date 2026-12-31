"use client";

import {useEffect, useState, type ReactNode} from "react";

export function useScrolled() {
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    // Separate thresholds keep the header from flickering around the top of the page.
    const update = () => setScrolled(current => window.scrollY > (current ? 2 : 16));
    update();
    window.addEventListener("scroll", update, {passive: true});
    return () => window.removeEventListener("scroll", update);
  }, []);

  return scrolled;
}

export function LandingHeader({children}: {children: ReactNode}) {
  const scrolled = useScrolled();
  return <header className="landing-header" data-scrolled={scrolled}>{children}</header>;
}
