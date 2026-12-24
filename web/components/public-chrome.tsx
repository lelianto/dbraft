import type {ReactNode} from "react";
import {CodeXml} from "lucide-react";
import {guide, repository} from "../lib/project-links";
import {LandingHeader} from "./landing-header";

/** `adaptive` swaps the wordmark with the color theme. Leave it off on pages that are always light. */
function Brand({width, height, adaptive}: {width: number; height: number; adaptive?: boolean}) {
  return <a href="/" className="landing-brand" aria-label="DBRaft home">
    <img src="/brand/dbraft-logo.svg" width={width} height={height} alt="" className={adaptive ? "brand-light" : undefined}/>
    {adaptive && <img src="/brand/dbraft-logo-dark.svg" width={width} height={height} alt="" className="brand-dark"/>}
  </a>;
}

export function PublicHeader({adaptive, children}: {adaptive?: boolean; children: ReactNode}) {
  return <LandingHeader>
    <div className="landing-container landing-nav">
      <Brand width={146} height={45} adaptive={adaptive}/>
      <nav aria-label="Main navigation">{children}</nav>
    </div>
  </LandingHeader>;
}

export function PublicFooter({adaptive, children}: {adaptive?: boolean; children: ReactNode}) {
  return <footer className="landing-footer">
    <div className="landing-container">
      <Brand width={130} height={40} adaptive={adaptive}/>
      <nav aria-label="Footer navigation">
        <a href={repository}><CodeXml size={16} aria-hidden="true"/>GitHub</a>
        <a href={guide}>Documentation</a>
        {children}
      </nav>
    </div>
  </footer>;
}
