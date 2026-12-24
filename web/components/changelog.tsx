import {parseInline, type Release} from "../lib/changelog";
import {guide, releaseURL, repository} from "../lib/project-links";
import {primaryButton, secondaryButton} from "../lib/dashboard-client";
import {PublicFooter, PublicHeader} from "./public-chrome";
import "../app/landing.css";
import "../app/changelog.css";

const longDate = new Intl.DateTimeFormat("en-GB", {dateStyle: "long", timeZone: "UTC"});

function Text({children}: {children: string}) {
  return parseInline(children).map((part, index) => part.kind === "code" ? <code key={index}>{part.text}</code> :
    part.kind === "link" ? <a key={index} href={part.href}>{part.text}</a> : part.text);
}

function Notes({release}: {release: Release}) {
  return <div className="release-notes">
    {release.sections.map((section, index) => <div key={section.title ?? index}>
      {section.title && <h3>{section.title}</h3>}
      {section.intro.map(text => <p key={text}><Text>{text}</Text></p>)}
      {section.items.length > 0 && <ul>{section.items.map(text => <li key={text}><Text>{text}</Text></li>)}</ul>}
    </div>)}
  </div>;
}

function Published({date}: {date: string}) {
  return <time dateTime={date}>{longDate.format(new Date(date))}</time>;
}

export function Changelog({releases}: {releases: Release[]}) {
  const latest = releases.find(release => release.date)!;
  const upcoming = releases.find(release => !release.date);
  const earlier = releases.filter(release => release.date && release !== latest);
  return <div className="public-page">
    <a className="skip-link" href="#changelog-main">Skip to content</a>
    <PublicHeader adaptive>
      <a className="landing-nav-docs" href={guide}>Docs</a>
      <a href="/changelog" aria-current="page">Changelog</a>
      <a className="landing-nav-source" href={repository}>GitHub</a>
      <a href="/dashboard">Dashboard</a>
    </PublicHeader>
    <main id="changelog-main" className="landing-container changelog">
      <header className="changelog-heading">
        <h1>Changelog</h1>
        <p>New features, fixes, and changes in each DBRaft release.</p>
      </header>

      <section id={latest.version} className="stage release-latest" aria-labelledby="latest-release">
        <div className="release-latest-heading">
          <div>
            <h2 id="latest-release">{latest.version}</h2>
            <p>Latest release · <Published date={latest.date!}/></p>
          </div>
          <div className="release-actions">
            <a className={primaryButton} href={releaseURL(latest.version)}>Download {latest.version}</a>
            <a className={secondaryButton} href={guide}>Installation guide</a>
          </div>
        </div>
        <div className="release-latest-notes"><Notes release={latest}/></div>
      </section>

      {upcoming && upcoming.sections.length > 0 && <section id="unreleased" className="release" aria-labelledby="unreleased-title">
        <div className="release-meta">
          <h2 id="unreleased-title">Unreleased</h2>
          <p>On the main branch. It ships with the next version.</p>
        </div>
        <Notes release={upcoming}/>
      </section>}

      {earlier.map(release => <section key={release.version} id={release.version} className="release" aria-labelledby={"release-" + release.version}>
        <div className="release-meta">
          <h2 id={"release-" + release.version}>{release.version}</h2>
          <p><Published date={release.date!}/></p>
          <a href={releaseURL(release.version)} aria-label={release.version + " on GitHub"}>View on GitHub</a>
        </div>
        <Notes release={release}/>
      </section>)}
    </main>
    <PublicFooter adaptive><a href="/dashboard">Dashboard</a></PublicFooter>
  </div>;
}
