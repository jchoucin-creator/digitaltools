# Takeout duplicate finder

Finds duplicate photos and files in a Google Takeout export, so you can free up Google storage. It is one web page that works offline. It uploads nothing and deletes nothing.

## Use it

1. In [Google Takeout](https://takeout.google.com), export only Drive and Google Photos, in .zip format.
2. In Chrome or Edge, open https://jchoucin-creator.github.io/digitaltools/takeout-duplicate-finder/, or download `index.html` and open it from your computer.
3. Drop in all the ZIP parts together, without unpacking them.
4. Review what it found, then use the clean-up list to delete the copies in Google.

It finds identical files, other versions of the same photo, similar shots taken within two minutes, and Drive files with copy-style names. It does not check Gmail.

It has been tested on a made-up export. Check the first few links before deleting many items.

## Change it

Edit the files in `source/`, then rebuild the page from this folder:

    python3 source/build.py source/vendor/libheif-bundle.js index.html

- `engine.js`: ZIP reading, Takeout layout and matching
- `worker.js`: hashing and picture decoding
- `ui.js`, `index.src.html`: the page

HEIC photos are decoded with [libheif-js](https://github.com/catdad-experiments/libheif-js) 1.23.7, unmodified, under the LGPL-3.0 (`source/vendor/LICENSE-libheif`).
