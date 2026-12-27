import type {Metadata} from "next";
import {site} from "./project-links";

const image = {
  path: "/brand/dbraft-preview.png",
  width: 1200,
  height: 630,
  type: "image/png",
  alt: "DBRaft: Database backups you can restore. Export, encrypt, upload, verify.",
};

/**
 * Open Graph and Twitter tags for a public page. Link previews need absolute URLs. Pages rendered at build time
 * don't know their own origin, so they leave it out and use the project site's copy of the image.
 */
export function shareMetadata(title: string, description: string, url?: URL): Pick<Metadata, "openGraph" | "twitter"> {
  const {path, ...details} = image;
  const images = [{...details, url: new URL(path, url ?? site).href}];
  return {
    openGraph: {type: "website", siteName: "DBRaft", locale: "en_US", title, description, url: url?.href, images},
    twitter: {card: "summary_large_image", title, description, images},
  };
}
