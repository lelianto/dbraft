import type {Metadata} from "next";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {Changelog} from "../../components/changelog";
import {parseChangelog} from "../../lib/changelog";

// Rendered once at build time. The page has no workspace data and is public in every deployment mode.
export const dynamic = "force-static";

export const metadata: Metadata = {
  title: "Changelog | DBRaft",
  description: "New features, fixes, and changes in each DBRaft release.",
};

export default function Page() {
  const source = readFileSync(join(/*turbopackIgnore: true*/ process.cwd(), "..", "CHANGELOG.md"), "utf8");
  return <Changelog releases={parseChangelog(source)}/>;
}
