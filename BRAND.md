# DBRaft brand guide

Use **DBRaft** in prose and pronounce it “dee-bee raft.” Use lowercase `dbraft` for the repository, executable, and CLI examples. The tagline is **Back up on your terms.** The GitHub description is **A self-hosted CLI for local database backups.**

DBRaft is written for developers and small teams. Use plain language and name the database formats, tools, and risks directly. Own your backups, choose your storage, and run it anywhere are product principles. Explain the platform and storage requirements when describing where the software runs.

## Assets

- Use the [canonical wordmark](assets/brand/dbraft-logo.svg) on light backgrounds and the [dark variant](assets/brand/dbraft-logo-dark.svg) on dark backgrounds. The dark variant changes the wordmark fill to Ivory. The outlined paths and Teal icon are shared.
- Use the [standalone icon](assets/brand/dbraft-icon.svg) for compact layouts and the [monochrome icon](assets/brand/dbraft-icon-monochrome.svg) for one-color output. The kit also supplies a [PNG icon](assets/brand/dbraft-icon.png), [GitHub avatar](assets/brand/dbraft-github-avatar.png), and [favicon](assets/brand/favicon.ico).
- Use the [1280 × 640 social preview](assets/brand/dbraft-social-preview.png) for GitHub link cards. It uses the canonical wordmark on Ivory.
- Use the [README PNG logo](assets/brand/dbraft-readme.png) as the centered README heading. Its white background keeps the canonical wordmark readable in either GitHub theme.
- Preserve the aspect ratio and the clear space in the SVG viewBox. Leave at least another 12 SVG units of clearance when placing the logo beside text or other marks at its native size. Scale the clear space with the logo.
- Use the full wordmark when readers need to identify the project. Use the icon at favicon and avatar sizes. Retain the original paths and palette. Avoid stretching, cropping, or adding effects.
- The dashboard serves copies of the canonical wordmarks and favicon from its own deployment. Update the copies when a corresponding source asset changes.

## Palette and type

| Color | Hex | Use |
| --- | --- | --- |
| Navy | `#102A43` | Wordmark and primary text |
| Teal | `#0F766E` | Icon, links, and accents |
| Ivory | `#F8F7F2` | Light backgrounds and dark-mode wordmark |
| Slate | `#516173` | Secondary text on light backgrounds |

The dashboard and public page use a white canvas, deep ink `#10252B` for text and primary actions, and a pale blue `#E5EFF8` panel for the most important content on a page. Reserve the interface teal `#00697A` for healthy, verified, and selected states. The dark theme stays pure black.

Use Mona Sans for interface headings and body copy and IBM Plex Mono for commands, code, and configuration. The SVG wordmark uses outlined paths and has no font dependency. GitHub renders Markdown with its own typefaces.
