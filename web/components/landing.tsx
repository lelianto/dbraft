import type {CSSProperties} from "react";
import Image from "next/image";
import {ArrowRight, CodeXml, FileText} from "lucide-react";
import {CopyCommand, CopyStatus} from "./landing-copy";
import {CutoverIllustration, EncryptIllustration, ScheduleIllustration} from "./landing-illustrations";
import {LandingMotion} from "./landing-motion";
import {LandingWorkflow} from "./landing-workflow";
import {PublicFooter, PublicHeader} from "./public-chrome";
import {primaryButton, secondaryButton} from "../lib/dashboard-client";
import {databaseBrands, databaseLogoPath} from "../lib/database-brands";
import {contextGuide, contextPreview, guide, npmPackage, repository} from "../lib/project-links";
import "../app/landing.css";

const commands = [
  {name: "Install", label: "Copy install command", command: "npm install -g @dbraft/cli@next"},
  {name: "Export a PostgreSQL database", label: "Copy export command", command: "dbraft postgres -output backups/postgres.dump"},
];

export default function Landing({googleSignup = false}: {googleSignup?: boolean}) {
  return <div className="dbraft-landing">
    <a className="skip-link" href="#landing-main">Skip to content</a>
    <PublicHeader>
      <a className="landing-nav-workflow" href="#workflow">Workflow</a>
      <a className="landing-nav-agents" href="#local-agents">Local agents</a>
      <a className="landing-nav-docs" href={guide}>Docs</a>
      <a href="/changelog">Changelog</a>
      <a className="landing-nav-source" href={repository}>GitHub</a>
      <a href="/dashboard">Sign in</a>
    </PublicHeader>
    <main id="landing-main">
      <section className="landing-hero">
        <div className="landing-container">
          <div className="landing-hero-copy">
            <h1>Database backups you can restore.</h1>
            <p className="landing-intro">DBRaft is open source. Self-host it to schedule backups, keep encrypted archives in your own storage, and verify recovery before an outage.</p>
            <div className="landing-actions">
              <a className={primaryButton} href={googleSignup ? "/dashboard" : guide}>
                {googleSignup ? "Create workspace with Google" : "Get started"}
              </a>
              <a className={secondaryButton} href={repository}><CodeXml size={17} aria-hidden="true"/>View source</a>
            </div>
            <a className="landing-context-link" href="#local-agents">Using Codex or Claude Code? Explore Context Timeline <ArrowRight size={16} aria-hidden="true"/></a>
          </div>
          <LandingWorkflow/>
        </div>
      </section>
      <section className="landing-section landing-container landing-start" id="install" aria-labelledby="landing-start-heading">
        <div>
          <h2 id="landing-start-heading">Install the CLI with npm</h2>
          <p>Run it on a Linux or macOS host that can reach your database. The npm package is a prerelease.</p>
          <div className="landing-start-links"><a href={npmPackage}>View on npm</a><a href={guide}>Other ways to install</a></div>
        </div>
        <ol className="landing-commands" data-motion="">
          {commands.map(({name, label, command}, index) => <li key={name} style={{"--index": index} as CSSProperties}>
            <h3>{name}</h3>
            <div className="landing-command"><code><span aria-hidden="true">$</span><span className="landing-typed">{command}</span></code><CopyCommand command={command} label={label}/></div>
          </li>)}
        </ol>
      </section>
      <section className="landing-section landing-container landing-engines" aria-labelledby="landing-engines-heading">
        <h2 id="landing-engines-heading">Supported databases</h2>
        <ul data-motion="">
          {databaseBrands.map(({name, file, href, kind}, index) => <li key={name} style={{"--index": index} as CSSProperties}>
            <a href={href} className="landing-engine" data-kind={kind}>
              <Image src={databaseLogoPath(file)} alt={kind === "symbol" ? "" : name}
                width={kind === "symbol" ? 26 : 84} height={36} unoptimized/>
              {kind === "symbol" && <span>{name}</span>}
            </a>
          </li>)}
        </ul>
      </section>
      <section className="landing-section landing-container" id="workflow">
        <div>
          <h2>From first export to a tested restore</h2>
          <p>Start with the CLI. Use the dashboard to manage supported PostgreSQL and MongoDB connections, see backup status, and run restore drills.</p>
        </div>
        <div className="landing-capabilities">
          <article data-motion="">
            <EncryptIllustration/>
            <div><h3>Choose your storage</h3>
            <p>Keep a local export or encrypt it with age before uploading through rclone. Verify the archive against a signed manifest before restore.</p></div>
          </article>
          <article data-motion="">
            <ScheduleIllustration/>
            <div><h3>Run on a schedule</h3>
            <p>Set an interval or a cron expression with your timezone. Check the worker's recent runs and open a completed backup in Recovery.</p></div>
          </article>
          <article data-motion="">
            <CutoverIllustration/>
            <div><h3>Plan PostgreSQL cutover</h3>
            <p>Mask data in isolation, resume from a checkpoint, and reconcile the target before switching the libpq route. Roll back when the verified state still matches.</p></div>
          </article>
        </div>
      </section>
      <section className="landing-section landing-container landing-agents" id="local-agents" aria-labelledby="landing-agents-heading">
        <div>
          <h2 id="landing-agents-heading">Keep your context when you switch coding agents</h2>
          <p>Save checkpoints from local Codex and Claude Code sessions. Search previous decisions and test results, then give the next agent a short handoff tied to the Git commit.</p>
          <p>Browse checkpoints in the dashboard or retrieve evidence through local, read-only MCP. Use the CLI for optional encrypted backups.</p>
          <div className="landing-handoff" data-motion="" aria-hidden="true">
            <span>Codex</span><i><FileText size={15}/></i><span>Claude Code</span>
          </div>
          <a className={secondaryButton} href={contextGuide}>Set up Context Timeline <ArrowRight size={16} aria-hidden="true"/></a>
        </div>
        <a className="landing-context-preview" href={contextPreview} aria-label="Open full-size Context Timeline preview">
          <Image src={contextPreview} alt="DBRaft dashboard with Codex and Claude Code checkpoints and an open handoff mode picker" width={1440} height={1050} unoptimized/>
        </a>
      </section>
    </main>
    <PublicFooter><a href="/changelog">Changelog</a><a href="/dashboard">Sign in with Google</a></PublicFooter>
    <CopyStatus/>
    <LandingMotion/>
  </div>;
}
