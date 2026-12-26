# Takeout duplicate finder

Finds duplicate photos, videos, documents, audio and other files in any folder or Google Takeout export, so you can free up Google storage. It is one web page that works offline. It uploads nothing and deletes nothing. On request, it moves the files you marked into one folder.

## Use it

For any folder, such as your Desktop, start at step 2 and choose that folder in step 3.

1. In [Google Takeout](https://takeout.google.com), export only Drive and Google Photos, in .zip format.
2. In Chrome or Edge, open https://jchoucin-creator.github.io/digitaltools/takeout-duplicate-finder/, or download `index.html` and open it from your computer.
3. Unpack all the ZIP parts and choose the folder. You can also drop in the ZIPs without unpacking them, but then you can only review.
4. Review what it found. Each tab has a button that selects everything in it. **Keep one of each** keeps the highest-resolution photo or video (or the heaviest, if the resolution is equal) and the most recently changed document.
   You can also mark every picture in a group by hand, and the page tells you that no copy will be kept.
   **Whole folders** selects everything in a folder, duplicate or not, such as contacts' profile photos.
5. In the clean-up list, **Move marked files to one folder** gathers them in a "To delete" folder inside the one you scanned. Check it and put it in the Trash. Browsers can't change files directly in the Desktop, Documents or Downloads folders, so for those the page saves a small script and gives you one line to paste in Terminal.

This clears your disk. It does not change your Google account.

It finds identical files, other versions of the same photo or video, similar shots taken within two minutes, Office and text documents with the same content, and files with copy-style names. Identical files are found whatever their type. PDFs match when they are identical or differ only in dates and hidden details. Audio must be identical. Files inside app packages, such as GarageBand projects, are left alone. It does not check Gmail.

It has been tested on a made-up export. Check the "To delete" folder before you empty the Trash.

## Change it

Edit the files in `source/`, then rebuild the page from this folder:

    python3 source/build.py source/vendor/libheif-bundle.js index.html

- `engine.js`: ZIP reading, Takeout layout and matching
- `worker.js`: hashing and picture decoding
- `ui.js`, `index.src.html`: the page

HEIC photos are decoded with [libheif-js](https://github.com/catdad-experiments/libheif-js) 1.23.7, unmodified, under the LGPL-3.0 (`source/vendor/LICENSE-libheif`).
