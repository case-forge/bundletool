# BundleTool

BundleTool makes court bundles for England and Wales. Give it PDFs, photos and Word documents, and it makes one PDF with an index, page numbers, bookmarks, sections and a cover page.

**Use it at [caseforge.uk/bundletool](https://caseforge.uk/bundletool/).** There is nothing to install and no account. Your documents are never uploaded: everything happens in your browser, on your own device.

BundleTool is a fork of [BunTool](https://buntool.co.uk) by Tris Sherliker, who wrote the original bundle engine. He has not reviewed or endorsed this version.

## What it does

- Builds the index and links it to the page numbers.
- Splits documents into sections, each with its own page numbers if you want them.
- Draws a cover page, or uses one you supply.
- Reads scanned pages so that they can be searched (English only).
- Opens password-protected PDFs once you give the password.
- Turns, splits, merges and removes pages.
- Cuts a finished bundle into parts small enough to email.
- Marks pages with a highlighter or a red pen.
- Blacks out words or areas for good, and checks that the text underneath has gone.
- Warns about a PDF with redactions marked but not applied, where the text underneath is still in the file.
- Works offline after your first visit, except for reading scanned pages.

Word documents are converted for their content, not their exact layout, so check the converted pages before you rely on them. The limits are 200 MB for one file and 450 MB for a bundle.

The [Guide](https://caseforge.uk/bundletool/guide/) explains how to use it.

## Run it yourself

You need Node 22 or later and Hugo extended 0.165 or later.

```sh
npm ci           # install the dependencies
hugo server      # http://localhost:1313/bundletool/
npm test         # run the tests
npm run build    # build the site into dist/
```

Serve the site from the root of its own host name. [docs/deploying.md](docs/deploying.md) covers the address and the response headers to set.

## Command line

The same engine can make a bundle from a JSON manifest and a folder of PDFs, JPEGs and PNGs, with no browser:

```sh
node scripts/build-cli.mjs manifest.json documents/ bundle.pdf
```

`--help` explains the options, and `--help settings` and `--help errors` list every setting and error code. The easiest way to get a manifest is Export manifest in the browser. There is also one in [examples/](examples/).

- **Word documents** and other photo types are refused, so convert them to PDF first.
- **Reading scanned pages** needs two optional packages, which `npm ci` installs. Without them the bundle still builds, but scanned pages cannot be searched.
- **Memory:** allow about 1.3 GB for a 175 MB, 100-page scan.
- **Scripts:** `--json` prints one JSON object, whether the build works or fails. The exit codes, error codes and JSON fields do not change within a major version.

## More

- [ARCHITECTURE.md](ARCHITECTURE.md): how the code is organised
- [docs/offline-mode.md](docs/offline-mode.md): how offline use works
- [Releases](https://github.com/case-forge/bundletool/releases): what has changed

If the page shows an error, it gives a code such as `BT-ADD-12`. Include it when you report a problem.

## Licence

The code is under the [Mozilla Public License 2.0](LICENSE), as BunTool is. The copyright and licence notices in BunTool's files stay in place. [NOTICE](NOTICE) lists the third-party components, and `THIRD-PARTY-LICENSES/` has their licences in full. The BunTool name is not licensed to us, which is why this tool has its own.
