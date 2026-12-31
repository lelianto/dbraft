"use client";

import {useEffect} from "react";

/**
 * Plays the animations inside every [data-motion] element when it scrolls into view, and rewinds them once it has left.
 * The markup is the finished state, so the page is complete without JavaScript or with reduced motion.
 */
export function LandingMotion() {
  useEffect(() => {
    const targets = document.querySelectorAll<HTMLElement>(".dbraft-landing [data-motion]");
    const enter = new IntersectionObserver(entries => {
      for (const {isIntersecting, target} of entries) if (isIntersecting) (target as HTMLElement).dataset.motion = "play";
    }, {rootMargin: "0px 0px -20% 0px"});
    const leave = new IntersectionObserver(entries => {
      for (const {isIntersecting, target} of entries) if (!isIntersecting) (target as HTMLElement).dataset.motion = "ready";
    });
    for (const target of targets) {
      leave.observe(target);
      enter.observe(target);
    }
    return () => {enter.disconnect(); leave.disconnect();};
  }, []);
  return null;
}
