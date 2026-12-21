---
name: site-hosting
description: Build, validate, publish, update, and remove static hosted web bundles under /sites/:slug/* respecting size and file count limits.
triggers:
  - "publish site"
  - "host static page"
  - "update hosted site"
  - "delete site"
steps:
  - "Assemble static HTML, CSS, and JS files (<= 20 files, <= 2 MiB total)."
  - "List existing sites with list_sites to avoid slug collisions or exceeding the 10-site limit."
  - "Publish or replace the bundle using publish_site or replace_site."
  - "Verify the returned local URL /sites/:slug/."
---

# Managed Site Hosting Skill

Publishes self-contained static web apps and landing pages via `HOSTED_SITE_*` tools (`list_sites`, `publish_site`, `replace_site`, `delete_site`).
